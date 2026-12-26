import { parse } from "@babel/parser";
import { isFunction, matchesPattern, type Node, traverse } from "@babel/types";
import { packageScripts } from "./migrations.js";

type Evidence = {
  source: string;
  reason: string;
  confidence: "confirmed" | "possible";
};

export type BuildInputs = Map<string, Evidence>;

function record(inputs: BuildInputs, name: string, evidence: Evidence) {
  const previous = inputs.get(name);
  if (
    !previous ||
    (previous.confidence === "possible" &&
      (evidence.confidence === "confirmed" || evidence.reason === "build validation"))
  )
    inputs.set(name, evidence);
}

/** Match only files found by the normal source walk. Never open a path from a shell command. */
export function buildScripts(cwd: string, inputs: BuildInputs) {
  const scripts = packageScripts(cwd);
  const files = new Set<string>();
  const pending = new Set(["prebuild", "build", "postbuild"]);
  for (const script of pending) {
    const command = scripts.get(script);
    if (!command) continue;
    for (const step of command.split(/&&|[;|]/)) {
      const [runner, ...args] = step.trim().split(/\s+/);
      if (runner && ["npm-run-all", "run-s", "run-p"].includes(runner)) {
        for (const arg of args) if (scripts.has(arg)) pending.add(arg);
      } else if (runner && ["pnpm", "yarn", "npm", "bun"].includes(runner)) {
        const name = args[0] === "run" ? args[1] : args[0];
        if (name) pending.add(name);
      }
      for (const [, file] of step.matchAll(
        /(?:^|\s)(?:node|tsx|ts-node|bun)\s+(?:\.\/)?([\w./-]+\.[cm]?[jt]sx?)\b/g,
      )) {
        if (file) files.add(file);
      }
      for (const [, name, required] of step
        .replace(/'[^']*'/g, "")
        .matchAll(/(?:^|[\s"=])\$\{?([A-Z_][A-Z_0-9]*)(?!\w)(:\?)?/g)) {
        if (name)
          record(inputs, name, {
            source: `package.json scripts.${script}`,
            reason: "build script",
            confidence: required ? "confirmed" : "possible",
          });
      }
    }
  }
  return files;
}

function readName(node: Node) {
  if (node.type !== "MemberExpression" || node.object.type !== "MemberExpression") return;
  const env = node.object;
  if (env.property.type !== "Identifier" || env.property.name !== "env" || env.computed) return;
  if (
    !(env.object.type === "Identifier" && env.object.name === "process") &&
    !(env.object.type === "MetaProperty" && env.object.meta.name === "import")
  )
    return;
  if (
    !node.computed &&
    node.property.type === "Identifier" &&
    /^[A-Za-z_]\w*$/.test(node.property.name)
  )
    return node.property.name;
  if (
    node.computed &&
    node.property.type === "StringLiteral" &&
    /^[A-Za-z_]\w*$/.test(node.property.value)
  )
    return node.property.value;
}

function rejectsMissing(node: Node, parent?: Node) {
  if (
    node.type !== "UnaryExpression" ||
    node.operator !== "!" ||
    parent?.type !== "IfStatement" ||
    parent.test !== node
  )
    return false;
  const body =
    parent.consequent.type === "BlockStatement" ? parent.consequent.body[0] : parent.consequent;
  return body?.type === "ThrowStatement";
}

const STATIC = new Set([
  "getStaticProps",
  "getStaticPaths",
  "generateStaticParams",
  "generateMetadata",
]);
function staticFunction(node: Node) {
  if (node.type === "FunctionDeclaration") return STATIC.has(node.id?.name ?? "");
  return (
    node.type === "VariableDeclarator" && node.id.type === "Identifier" && STATIC.has(node.id.name)
  );
}

/** Only inline z.object(...).parse(process.env) supplies both the shape and its input. */
function inspectValidation(node: Node, path: string, inputs: BuildInputs) {
  if (
    node.type !== "CallExpression" ||
    node.callee.type !== "MemberExpression" ||
    node.callee.property.type !== "Identifier" ||
    node.callee.property.name !== "parse"
  )
    return;
  const [arg] = node.arguments;
  const schema = node.callee.object;
  if (
    !arg ||
    !matchesPattern(arg, "process.env") ||
    schema.type !== "CallExpression" ||
    !matchesPattern(schema.callee, "z.object") ||
    schema.arguments[0]?.type !== "ObjectExpression"
  )
    return;
  for (const field of schema.arguments[0].properties) {
    if (field.type !== "ObjectProperty" || field.computed || field.key.type !== "Identifier")
      continue;
    let rule = field.value;
    while (rule.type === "CallExpression" && rule.callee.type === "MemberExpression") {
      const method = rule.callee.property;
      if (
        method.type !== "Identifier" ||
        ["optional", "nullish", "default", "catch"].includes(method.name)
      )
        break;
      rule = rule.callee.object;
    }
    if (rule.type === "Identifier" && rule.name === "z") {
      record(inputs, field.key.name, {
        source: `${path}:${field.loc?.start.line ?? 1}`,
        reason: "environment schema",
        confidence: "possible",
      });
    }
  }
}

/** Parse source as data. Omit syntax errors and literals from diagnostics. */
export function inspectSource(
  path: string,
  text: string,
  script: boolean,
  application: boolean,
  inputs: BuildInputs,
  reference: (name: string, fallback: boolean) => void,
): string | undefined {
  const page = /^(?:src\/)?app\/(?:.*\/)?(?:page|layout)\.[jt]sx?$/.test(path);
  const config = /^next\.config\.[cm]?[jt]s$/.test(path);
  const validation = /(?:^|\/)(?:env|check-env|validate-env)(?:\.[\w-]+)?\.[cm]?[jt]sx?$/.test(
    path,
  );
  if (!script && !validation && !text.includes(".env") && !(page && text.includes("prisma.")))
    return;
  let ast: ReturnType<typeof parse>;
  try {
    ast = parse(text, {
      sourceType: "unambiguous",
      plugins: ["typescript", ...(/\.([jt]sx|js)$/.test(path) ? ["jsx" as const] : [])],
    });
  } catch {
    // Unsupported syntax should not break the existing inventory.
    for (const [, name] of text.matchAll(
      /(?:process|import\.meta)\.env(?:\.|\[['"])([A-Za-z_]\w*)/g,
    )) {
      if (name) reference(name, false);
    }
    return;
  }
  const dynamic = /\bdynamic\s*=\s*['"]force-dynamic['"]|\b(?:unstable_noStore|noStore)\s*\(/.test(
    text,
  );
  let query: string | undefined;
  traverse(ast, (node, ancestors) => {
    if (
      node.type === "CallExpression" &&
      (script || config || (application && !ancestors.some((a) => isFunction(a.node))))
    ) {
      inspectValidation(node, path, inputs);
    }
    const source = `${path}:${node.loc?.start.line ?? 1}`;
    if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === "checkMissing" &&
      script &&
      node.arguments[0]?.type === "ArrayExpression"
    ) {
      for (const arg of node.arguments[0].elements) {
        if (arg?.type === "StringLiteral" && /^[A-Z_][A-Z_0-9]*$/.test(arg.value))
          record(inputs, arg.value, { source, reason: "build validation", confidence: "possible" });
      }
    }
    if (
      page &&
      !dynamic &&
      (!path.includes("[") || text.includes("generateStaticParams")) &&
      node.type === "CallExpression" &&
      node.callee.type === "MemberExpression" &&
      node.callee.object.type === "MemberExpression" &&
      node.callee.object.object.type === "Identifier" &&
      node.callee.object.object.name === "prisma"
    )
      query ??= source;
    const name = readName(node);
    if (!name) return;
    const parent = ancestors.at(-1)?.node;
    const fallback =
      parent?.type === "LogicalExpression" &&
      parent.left === node &&
      (parent.operator === "??" || parent.operator === "||");
    reference(name, fallback);
    if (fallback || (!script && !config && !application)) return;
    const topLevel = !ancestors.some((a) => isFunction(a.node));
    const guard = parent && rejectsMissing(parent, ancestors.at(-2)?.node);
    const staticHook =
      /^(?:src\/)?(?:app|pages)\//.test(path) && ancestors.some((a) => staticFunction(a.node));
    let reason: string;
    if (script) reason = guard ? "build validation" : "build script";
    else if (config && topLevel) reason = "Next.js configuration";
    else if (staticHook) reason = "Next.js static rendering";
    else if (topLevel && (guard || validation)) reason = "module-level validation";
    else if (name.startsWith("NEXT_PUBLIC_")) reason = "Next.js public variable";
    else return;
    const confirmed = (script || config) && guard && ancestors.at(-3)?.node.type === "Program";
    record(inputs, name, { source, reason, confidence: confirmed ? "confirmed" : "possible" });
  });
  return query;
}
