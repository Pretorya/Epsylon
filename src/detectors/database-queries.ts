import { isFunction, type Node, type Program } from "@babel/types";

export type DatabaseQuery = {
  source: string;
  phase: "prerender" | "build-query" | "runtime" | "uncertain";
  evidence: string;
};

export function isQuery(node: Node) {
  if (node.type === "TaggedTemplateExpression") {
    const tag = node.tag;
    return (
      tag.type === "MemberExpression" &&
      !tag.computed &&
      tag.object.type === "Identifier" &&
      ["db", "prisma"].includes(tag.object.name) &&
      tag.property.type === "Identifier" &&
      ["$queryRaw", "$executeRaw"].includes(tag.property.name)
    );
  }
  if (
    node.type !== "CallExpression" ||
    node.callee.type !== "MemberExpression" ||
    node.callee.computed
  )
    return false;
  const { object, property } = node.callee;
  if (property.type !== "Identifier") return false;
  if (object.type === "Identifier" && ["prisma", "db", "pool", "client"].includes(object.name))
    return /^\$(?:queryRaw|executeRaw)(?:Unsafe)?$|^\$connect$|^(?:query|select|execute)$/.test(
      property.name,
    );
  return (
    object.type === "MemberExpression" &&
    object.object.type === "Identifier" &&
    ["prisma", "db"].includes(object.object.name) &&
    /^(?:find(?:First|Unique|Many)(?:OrThrow)?|count|aggregate|groupBy|create|update|delete|upsert|createMany|updateMany|deleteMany)$/.test(
      property.name,
    )
  );
}

// Use actual exports and calls. A comment mentioning force-dynamic, or a
// noStore call in another function, says nothing about this query.
export function executionDetector(program: Program, path: string, build: boolean) {
  const exports = new Map<Node, string>();
  const requestFunctions = new Set<Node>();
  const noStore = new Set<string>();
  const connection = new Set<string>();
  let dynamic = false,
    forceStatic = false;
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration" && statement.importKind !== "type") {
      for (const binding of statement.specifiers) {
        if (
          binding.type !== "ImportSpecifier" ||
          binding.imported.type !== "Identifier" ||
          binding.importKind === "type"
        )
          continue;
        if (statement.source.value === "next/cache" && binding.imported.name === "unstable_noStore")
          noStore.add(binding.local.name);
        if (statement.source.value === "next/server" && binding.imported.name === "connection")
          connection.add(binding.local.name);
      }
    }
    if (statement.type === "ExportDefaultDeclaration")
      exports.set(statement.declaration, "default");
    if (statement.type !== "ExportNamedDeclaration") continue;
    const declaration = statement.declaration;
    if (declaration?.type === "FunctionDeclaration" && declaration.id)
      exports.set(declaration, declaration.id.name);
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const { id, init } of declaration.declarations) {
      if (id.type !== "Identifier" || !init) continue;
      if (isFunction(init)) exports.set(init, id.name);
      if (id.name === "dynamic" && init.type === "StringLiteral") {
        dynamic = init.value === "force-dynamic";
        forceStatic = init.value === "force-static";
      }
    }
  }
  const staticParams = [...exports.values()].includes("generateStaticParams");
  const pages = /^(?:src\/)?pages\//.test(path);
  const api = /^(?:src\/)?pages\/api\//.test(path);
  const route = /\/route\.[jt]sx?$/.test(path);

  return (node: Node, ancestors: readonly { node: Node }[]) => {
    const fn = ancestors.findLast((a) => isFunction(a.node))?.node;
    if (fn && node.type === "CallExpression" && node.callee.type === "Identifier") {
      const awaited = ancestors.at(-1)?.node.type === "AwaitExpression";
      const index = awaited ? -2 : -1;
      // Only a preceding, unconditional statement in the same function can
      // establish a request boundary. A conditional call is insufficient.
      if (
        ancestors.at(index)?.node.type === "ExpressionStatement" &&
        ancestors.at(index - 1)?.node.type === "BlockStatement" &&
        ancestors.at(index - 2)?.node === fn &&
        (noStore.has(node.callee.name) || (awaited && connection.has(node.callee.name)))
      )
        requestFunctions.add(fn);
    }
    const hook = fn && exports.get(fn);
    function add(phase: DatabaseQuery["phase"], evidence: string) {
      return { phase, evidence };
    }
    if (build) return add("build-query", "Query in a build script or Next.js configuration");
    if (!fn) return add("build-query", "Module-level query may run on import");
    if (hook && ["getStaticProps", "getStaticPaths", "generateStaticParams"].includes(hook))
      return add("prerender", "Query in a static generation hook");
    if (
      hook === "getServerSideProps" ||
      (api && hook === "default") ||
      (route && hook && /^(POST|PUT|DELETE|PATCH)$/.test(hook))
    )
      return add("runtime", "Request handler query");
    if (!hook || (hook !== "default" && hook !== "GET" && hook !== "generateMetadata"))
      return add("uncertain", "Query in a helper or wrapper with unresolved call timing");
    if (requestFunctions.has(fn) || dynamic)
      return add("runtime", "Query in a dynamic request path");
    if (pages || (route && !forceStatic) || (path.includes("[") && !staticParams && !forceStatic))
      return add("uncertain", "Rendering depends on routing, caching or static parameters");
    return add("prerender", "Query in a potentially prerendered route");
  };
}

export function queryDetector(
  program: Program,
  path: string,
  build: boolean,
  queries: DatabaseQuery[],
) {
  const timing = executionDetector(program, path, build);
  return (node: Node, ancestors: readonly { node: Node }[], source: string) => {
    const when = timing(node, ancestors);
    if (isQuery(node)) queries.push({ source, ...when });
  };
}
