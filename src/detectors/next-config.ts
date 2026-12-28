import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { matchesPattern, type Node, traverseFast } from "@babel/types";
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

// Only follow a directly exported literal or one local const. Other references
// to that const could mutate the object before Next reads it.
function staticConfig(file: string, source: string) {
  const program = parseSource(file, source)?.program;
  if (!program || program.interpreter) return;
  const paths = new Set<string>();
  const functions = new Set<string>();
  const locals = new Map<string, Node>();
  let exported: Node | undefined;
  let commonJS = false;
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      if (statement.importKind === "type") continue;
      for (const binding of statement.specifiers) {
        const name = binding.local.name;
        if (["__dirname", "module", "require"].includes(name)) return;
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
  if (exported?.type === "Identifier") {
    const name = exported.name;
    let count = 0;
    traverseFast(program, (node) => {
      if (node.type === "Identifier" && node.name === name) count++;
    });
    if (count !== 2) return;
    exported = locals.get(name);
  }
  if (exported?.type !== "ObjectExpression" || exported.start == null) return;
  const fields = new Map<string, Node>();
  for (const property of exported.properties) {
    if (property.type === "SpreadElement" || property.computed) return;
    const key =
      property.key.type === "Identifier"
        ? property.key.name
        : property.key.type === "StringLiteral"
          ? property.key.value
          : undefined;
    if (!key || key === "__proto__" || fields.has(key)) return;
    fields.set(key, property.type === "ObjectProperty" ? unwrap(property.value) : property);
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

export function inspectNextConfig(cwd: string) {
  const root = workspaceRoot(cwd);
  const up = relative(cwd, root).split(sep).join("/");
  const config = configFile(cwd);
  const { file, source } = config;
  const literal = source === undefined ? undefined : staticConfig(file, source);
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
