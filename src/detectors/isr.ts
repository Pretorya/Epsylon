import { isFunction, type Node, traverse } from "@babel/types";
import { parseSource } from "./javascript.js";

function unwrap(node: Node | null | undefined) {
  while (node?.type === "TSAsExpression" || node?.type === "TSSatisfiesExpression")
    node = node.expression;
  return node ?? undefined;
}

function property(node: Node | undefined, name: string) {
  const object = unwrap(node);
  if (object?.type !== "ObjectExpression") return;
  for (const field of object.properties) {
    if (field.type !== "ObjectProperty" || field.computed) continue;
    if (
      (field.key.type === "Identifier" && field.key.name === name) ||
      (field.key.type === "StringLiteral" && field.key.value === name)
    )
      return field.value;
  }
}

function enabled(value: Node | null | undefined) {
  const node = unwrap(value);
  if (!node || node.type === "NullLiteral") return false;
  if (node.type === "BooleanLiteral") return node.value;
  return node.type !== "NumericLiteral" || node.value > 0;
}

/** Only the object returned by getStaticProps controls Pages Router revalidation. */
function staticPropsResult(value: Node | null | undefined): boolean {
  const node = unwrap(value);
  if (node?.type === "ConditionalExpression")
    return staticPropsResult(node.consequent) || staticPropsResult(node.alternate);
  return enabled(property(node, "revalidate"));
}

/** A revalidate property alone can be an SWR option, even in a page module. */
export function hasIsr(path: string, text: string): boolean {
  if (!text.includes("revalidate")) return false;
  const ast = parseSource(path, text);
  if (!ast || ast.program.directives.some(({ value }) => value.value === "use client"))
    return false;

  const segment = /^(?:src\/)?app\/(?:.*\/)?(?:page|layout|route)\.[cm]?[jt]sx?$/.test(path);
  const pages = /^(?:src\/)?pages\/(?!api\/)/.test(path);
  let staticProps: Node | undefined;
  for (const statement of ast.program.body) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    const declaration = statement.declaration;
    if (
      pages &&
      declaration?.type === "FunctionDeclaration" &&
      declaration.id?.name === "getStaticProps"
    )
      staticProps = declaration;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const { id, init } of declaration.declarations) {
      if (id.type !== "Identifier") continue;
      if (segment && id.name === "revalidate" && enabled(init)) return true;
      if (pages && id.name === "getStaticProps") staticProps = unwrap(init);
    }
  }

  let found =
    staticProps?.type === "ArrowFunctionExpression" && staticPropsResult(staticProps.body);
  traverse(ast, (node, ancestors) => {
    if (found) return;
    if (
      staticProps &&
      node.type === "ReturnStatement" &&
      ancestors.findLast((a) => isFunction(a.node))?.node === staticProps
    ) {
      found = staticPropsResult(node.argument);
    }
    if (node.type !== "CallExpression" || node.callee.type !== "Identifier") return;
    const args = node.arguments;
    if (node.callee.name === "fetch")
      found = enabled(property(property(args[1], "next"), "revalidate"));
    if (node.callee.name === "unstable_cache") found = enabled(property(args[2], "revalidate"));
  });
  return found;
}
