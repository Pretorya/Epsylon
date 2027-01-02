import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isFunction, matchesPattern, type Node, traverseFast } from "@babel/types";
import { parseSource } from "./javascript.js";
import { workspaceRoot } from "./workspace.js";

type State = "missing" | "compatible" | "incompatible" | "indeterminate";
type Finding = {
  setting: "output" | "outputFileTracingRoot" | "distDir";
  state: State;
  evidence: string;
  remedy: string;
};
type Config = {
  file: string;
  source?: string;
  offset?: number;
  commonJS?: boolean;
  directives?: boolean;
  mode?: number;
  problem?: string;
};
const files = [
  "next.config.js",
  "next.config.mjs",
  "next.config.ts",
  "next.config.mts",
  "next.config.cjs",
  "next.config.cts",
];

function configFile(cwd: string): Config {
  const found = files.filter((name) => lstatSync(join(cwd, name), { throwIfNoEntry: false }));
  const file = found[0];
  if (!file) return { file: "next.config.mjs" };
  if (found.length > 1)
    return {
      file: found.join(", "),
      problem: "Multiple configuration files. Keep one supported config.",
    };
  if (/\.c[jt]s$/.test(file)) return { file, problem: "Unsupported configuration extension." };
  const path = join(cwd, file);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1)
    return { file, problem: "Expected a single regular file without links." };
  const bytes = readFileSync(path);
  const source = bytes.toString("utf8");
  if (!bytes.equals(Buffer.from(source))) return { file, problem: "Expected UTF-8." };
  return { file, source, mode: stat.mode & 0o777 };
}

function unwrap(node: Node): Node {
  while (
    node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSTypeAssertion"
  )
    node = node.expression;
  return node;
}

function pathRequire(node: Node) {
  return (
    node.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === "require" &&
    node.arguments.length === 1 &&
    node.arguments[0]?.type === "StringLiteral" &&
    /^(node:)?path$/.test(node.arguments[0].value)
  );
}

// A local config or plugin list must have just its declaration and its use.
// Additional references could mutate it before the export.
function singleUse(program: Node, name: string) {
  let count = 0;
  traverseFast(program, (node) => {
    if (node.type === "Identifier" && node.name === name) count++;
  });
  return count === 2;
}

type Plugin = "withBotId" | "createMDX";

function knownPlugin(node: Node, imports: Map<string, Plugin>) {
  if (node.type === "Identifier") return imports.get(node.name) === "withBotId";
  return (
    node.type === "CallExpression" &&
    node.arguments.length === 0 &&
    node.callee.type === "Identifier" &&
    imports.get(node.callee.name) === "createMDX"
  );
}

// Match exactly plugin(config) or plugins.reduce((config, plugin) => plugin(config), base).
// Only follow imported bindings, never infer a plugin from a local variable name.
function wrappedObject(
  call: Extract<Node, { type: "CallExpression" }>,
  program: Node,
  imports: Map<string, Plugin>,
  locals: Map<string, Node>,
  allowed: Set<Node>,
) {
  const { callee, arguments: args } = call;
  if (args.length === 1 && knownPlugin(callee, imports)) {
    allowed.add(call);
    allowed.add(callee);
    return args[0];
  }
  if (
    args.length !== 2 ||
    callee.type !== "MemberExpression" ||
    callee.computed ||
    callee.property.type !== "Identifier" ||
    callee.property.name !== "reduce" ||
    callee.object.type !== "Identifier" ||
    !singleUse(program, callee.object.name)
  )
    return;
  const list = locals.get(callee.object.name);
  if (
    list?.type !== "ArrayExpression" ||
    !list.elements.length ||
    !list.elements.every((item) => item && knownPlugin(item, imports))
  )
    return;
  const reducer = args[0];
  if (reducer?.type !== "ArrowFunctionExpression" || reducer.async || reducer.params.length !== 2)
    return;
  const [config, plugin] = reducer.params;
  const { body } = reducer;
  if (
    config?.type !== "Identifier" ||
    plugin?.type !== "Identifier" ||
    body.type !== "CallExpression" ||
    body.callee.type !== "Identifier" ||
    body.callee.name !== plugin.name ||
    body.arguments.length !== 1 ||
    body.arguments[0]?.type !== "Identifier" ||
    body.arguments[0].name !== config.name
  )
    return;
  allowed.add(call);
  allowed.add(reducer);
  allowed.add(body);
  for (const plugin of list.elements) if (plugin) allowed.add(plugin);
  return args[1];
}

type Property = Extract<Node, { type: "ObjectExpression" }>["properties"][number];
function propertyName(property: Property) {
  if (property.type === "SpreadElement" || property.computed) return;
  if (property.key.type === "Identifier") return property.key.name;
  if (property.key.type === "StringLiteral") return property.key.value;
}

// Chatbot conditionally spreads routing options. Both alternatives must be
// literal objects whose keys cannot override any setting the inspector checks.
function routingSpread(node: Node) {
  return (
    node.type === "ConditionalExpression" &&
    [node.consequent, node.alternate].every(
      (branch) =>
        branch.type === "ObjectExpression" &&
        branch.properties.every((p) => {
          const name = propertyName(p);
          return name === "assetPrefix" || name === "basePath" || name === "redirects";
        }),
    )
  );
}

const executable = new Set<Node["type"]>([
  "CallExpression",
  "OptionalCallExpression",
  "NewExpression",
  "TaggedTemplateExpression",
  "AwaitExpression",
  "ClassExpression",
  "UpdateExpression",
  "AssignmentExpression",
  "ImportExpression",
]);

function staticConfig(file: string, source: string, auto: boolean) {
  const program = parseSource(file, source)?.program;
  if (!program || program.interpreter) return;
  const plugins = new Map<string, Plugin>();
  const paths = new Set<string>();
  const functions = new Set<string>();
  const locals = new Map<string, Node>();
  const allowed = new Set<Node>();
  let exported: Node | undefined;
  let commonJS = false;
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      if (statement.importKind === "type") continue;
      if (
        auto &&
        !["botid/next/config", "fumadocs-mdx/next", "path", "node:path"].includes(
          statement.source.value,
        )
      )
        return;
      for (const binding of statement.specifiers) {
        const name = binding.local.name;
        if (["__dirname", "module", "require"].includes(name)) return;
        if (
          binding.type === "ImportSpecifier" &&
          binding.importKind !== "type" &&
          binding.imported.type === "Identifier"
        ) {
          const imported = binding.imported.name;
          if (
            (statement.source.value === "botid/next/config" && imported === "withBotId") ||
            (statement.source.value === "fumadocs-mdx/next" && imported === "createMDX")
          )
            plugins.set(name, imported);
        }
        if (!/^(node:)?path$/.test(statement.source.value)) continue;
        if (binding.type !== "ImportSpecifier") paths.add(name);
        else if (
          binding.importKind !== "type" &&
          binding.imported.type === "Identifier" &&
          ["resolve", "join"].includes(binding.imported.name)
        )
          functions.add(name);
      }
    } else if (statement.type === "VariableDeclaration" && statement.kind === "const") {
      for (const { id, init } of statement.declarations) {
        if (
          !init ||
          id.type !== "Identifier" ||
          ["__dirname", "module", "require"].includes(id.name)
        )
          return;
        if (pathRequire(init)) paths.add(id.name);
        locals.set(id.name, unwrap(init));
      }
    } else if (statement.type === "ExportDefaultDeclaration" && !exported) {
      exported = unwrap(statement.declaration);
    } else if (
      statement.type === "ExpressionStatement" &&
      statement.expression.type === "AssignmentExpression" &&
      statement.expression.operator === "=" &&
      matchesPattern(statement.expression.left, "module.exports") &&
      !exported
    ) {
      allowed.add(statement.expression);
      commonJS = true;
      exported = unwrap(statement.expression.right);
    } else if (
      !["TSInterfaceDeclaration", "TSTypeAliasDeclaration", "EmptyStatement"].includes(
        statement.type,
      )
    )
      return;
  }
  if (commonJS && /\.m[jt]s$/.test(file)) return;
  const wrapper = exported?.type === "CallExpression" ? exported : undefined;
  if (exported?.type === "CallExpression")
    exported = wrappedObject(exported, program, plugins, locals, allowed);
  if (exported?.type === "Identifier") {
    if (!singleUse(program, exported.name)) return;
    exported = locals.get(exported.name);
  }
  if (exported?.type !== "ObjectExpression" || exported.start == null) return;
  const fields = new Map<string, Node>();
  for (const property of exported.properties) {
    if (wrapper && property.type === "SpreadElement" && routingSpread(property.argument)) continue;
    const key = propertyName(property);
    if (!key || key === "__proto__" || fields.has(key)) return;
    fields.set(key, property.type === "ObjectProperty" ? unwrap(property.value) : property);
  }
  if (auto) {
    // The automatic path is stricter than a human-reviewed fix. Only the
    // previously matched wrapper/reducer and verified tracing calls may run.
    const tracing = fields.get("outputFileTracingRoot");
    if (tracing) allowed.add(tracing);
    let unsafe = false;
    traverseFast(program, (node) => {
      if (allowed.has(node)) return;
      if (node.type === "CallExpression" && pathRequire(node)) return;
      if (isFunction(node) || executable.has(node.type)) unsafe = true;
    });
    if (unsafe) return;
  }
  return {
    offset: exported.start + 1,
    commonJS,
    fields,
    paths,
    functions,
    usesDirname: commonJS || file.endsWith(".ts"),
    directives: program.directives.length > 0,
  };
}

type Literal = NonNullable<ReturnType<typeof staticConfig>>;

function appDirectory(node: Node, literal: Literal) {
  if (node.type === "Identifier") return literal.usesDirname && node.name === "__dirname";
  return (
    !literal.commonJS &&
    node.type === "MemberExpression" &&
    node.object.type === "MetaProperty" &&
    node.object.meta.name === "import" &&
    node.object.property.name === "meta" &&
    !node.computed &&
    node.property.type === "Identifier" &&
    node.property.name === "dirname"
  );
}

function tracingRoot(value: Node, literal: Literal, cwd: string, root: string): State {
  if (appDirectory(value, literal)) return cwd === root ? "compatible" : "incompatible";
  // A local absolute path may be meaningless in the Docker build context.
  if (value.type === "StringLiteral")
    return isAbsolute(value.value) ? "indeterminate" : "incompatible";
  if (value.type !== "CallExpression") return "indeterminate";
  const { callee, arguments: args } = value;
  const known =
    callee.type === "Identifier"
      ? literal.functions.has(callee.name)
      : callee.type === "MemberExpression" &&
        !callee.computed &&
        callee.property.type === "Identifier" &&
        ["resolve", "join"].includes(callee.property.name) &&
        (pathRequire(callee.object) ||
          (callee.object.type === "Identifier" && literal.paths.has(callee.object.name)));
  const base = args[0];
  if (!known || !base || !appDirectory(base, literal)) return "indeterminate";
  let directory = cwd;
  for (const arg of args.slice(1)) {
    if (arg.type !== "StringLiteral" || isAbsolute(arg.value) || arg.value.includes("\\"))
      return "indeterminate";
    directory = resolve(directory, arg.value);
  }
  return directory === root ? "compatible" : "incompatible";
}

function expectedString(node: Node, expected: string): State {
  if (node.type === "StringLiteral") return node.value === expected ? "compatible" : "incompatible";
  if (
    node.type === "BooleanLiteral" ||
    node.type === "NumericLiteral" ||
    node.type === "NullLiteral"
  )
    return "incompatible";
  return "indeterminate";
}

export function inspectNextConfig(cwd: string, root = workspaceRoot(cwd), { auto = false } = {}) {
  const up = relative(cwd, root).split(sep).join("/");
  const config = configFile(cwd);
  const { file, source } = config;
  const literal = source === undefined ? undefined : staticConfig(file, source, auto);
  if (literal) {
    config.offset = literal.offset;
    config.commonJS = literal.commonJS;
    config.directives = literal.directives;
  } else if (source !== undefined)
    config.problem =
      "Cannot verify a single static exported object. Review wrappers, spreads, computed keys and syntax manually.";
  const output = literal?.fields.get("output");
  const findings: Finding[] = [];
  const evidenceByState = {
    missing: "Property absent.",
    indeterminate: "Expression cannot be verified statically.",
    incompatible: "Conflicting static setting.",
    compatible: "Static setting matches.",
  };
  function report(setting: Finding["setting"], state: State, remedy: string) {
    const evidence =
      config.problem ?? (source === undefined ? "No app config found." : evidenceByState[state]);
    findings.push({ setting, state, evidence, remedy });
  }
  const absent = config.problem ? "indeterminate" : "missing";
  report(
    "output",
    output ? expectedString(output, "standalone") : absent,
    'Docker copies .next/standalone. Use output: "standalone" for a Node server.',
  );
  const tracing = literal?.fields.get("outputFileTracingRoot");
  if (up || tracing) {
    report(
      "outputFileTracingRoot",
      tracing && literal ? tracingRoot(tracing, literal, cwd, root) : absent,
      `For the expected .next/standalone server layout, set outputFileTracingRoot to the absolute ${up ? "workspace" : "app"} root (${up || "."} from the app).`,
    );
  }
  const dist = literal?.fields.get("distDir");
  if (dist)
    report(
      "distDir",
      expectedString(dist, ".next"),
      "Docker copies .next/standalone. Keep the default .next directory or adapt the Dockerfile manually.",
    );
  return { config, findings, up };
}
