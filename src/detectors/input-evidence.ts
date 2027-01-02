import { matchesPattern, type Node } from "@babel/types";
import { readName } from "./build-inputs.js";

export const BOOLEAN_STRING = "boolean string (true or false)";
export const COOKIE_DOMAIN = "registrable cookie domain without protocol, port or path";

export type Phase = "build" | "runtime" | "shared" | "unknown";
export type Requirement = "required" | "conditional" | "optional" | "unknown";
export type InputEvidence = {
  source: string;
  phase: Phase;
  requirement: Requirement;
  reason: string;
  shape?: string;
};
type Ancestors = readonly { node: Node }[];

function property(node: Node) {
  if (node.type !== "ObjectProperty" || node.computed) return;
  const name =
    node.key.type === "Identifier"
      ? node.key.name
      : node.key.type === "StringLiteral"
        ? node.key.value
        : undefined;
  if (name && /^[A-Za-z_]\w*$/.test(name)) return name;
}

function shape(node: Node) {
  let rule = node;
  let optional = false;
  const formats = new Set<string>();
  while (
    rule.type === "CallExpression" &&
    rule.callee.type === "MemberExpression" &&
    !rule.callee.computed &&
    rule.callee.property.type === "Identifier"
  ) {
    const method = rule.callee.property.name;
    const arg = rule.arguments[0];
    if (["preprocess", "transform", "pipe", "or", "union", "any", "unknown"].includes(method))
      return;
    if (["optional", "default", "nullish", "catch"].includes(method)) optional = true;
    if (method === "url") formats.add("absolute URL with a protocol");
    if (method === "email") formats.add("email address");
    if (
      method === "min" &&
      arg?.type === "NumericLiteral" &&
      Number.isSafeInteger(arg.value) &&
      arg.value > 0 &&
      arg.value <= 4096 &&
      matchesPattern(
        rule.callee.object.type === "CallExpression"
          ? rule.callee.object.callee
          : rule.callee.object,
        "z.string",
      )
    )
      formats.add(`string of at least ${arg.value} characters`);
    if (method === "enum" && arg?.type === "ArrayExpression")
      formats.add(
        arg.elements.length === 2 &&
          ["true", "false"].every((v) =>
            arg.elements.some((el) => el?.type === "StringLiteral" && el.value === v),
          )
          ? BOOLEAN_STRING
          : "one of the allowed strings in the schema",
      );
    rule = rule.callee.object;
  }
  if (rule.type !== "Identifier") return;
  if (rule.name === "cookieDomainSchema") formats.add(COOKIE_DOMAIN);
  else if (rule.name !== "z") return;
  return { optional, shape: [...formats].join(", ") || "schema-compatible value" };
}

// Only associate keys with environment validators, never arbitrary request schemas.
export function schemaFields(node: Node, schemas: Map<string, Node>) {
  if (node.type !== "CallExpression") return [];
  const arg = node.arguments[0];
  const objects: Node[] = [];
  if (
    node.callee.type === "MemberExpression" &&
    !node.callee.computed &&
    node.callee.property.type === "Identifier" &&
    node.callee.property.name === "parse" &&
    arg &&
    matchesPattern(arg, "process.env")
  ) {
    const target = node.callee.object;
    let rule = target.type === "Identifier" ? schemas.get(target.name) : target;
    // Refinements validate the parsed object without making required fields optional.
    while (
      rule?.type === "CallExpression" &&
      rule.callee.type === "MemberExpression" &&
      !rule.callee.computed &&
      rule.callee.property.type === "Identifier" &&
      ["refine", "superRefine"].includes(rule.callee.property.name)
    )
      rule = rule.callee.object;
    if (
      rule?.type === "CallExpression" &&
      matchesPattern(rule.callee, "z.object") &&
      rule.arguments[0]
    )
      objects.push(rule.arguments[0]);
  } else if (
    node.callee.type === "Identifier" &&
    node.callee.name === "createEnv" &&
    arg?.type === "ObjectExpression"
  ) {
    for (const group of arg.properties)
      if (
        group.type === "ObjectProperty" &&
        ["server", "client", "shared"].includes(property(group) ?? "")
      )
        objects.push(group.value);
  }
  return objects.flatMap((object) =>
    object.type === "ObjectExpression"
      ? object.properties.flatMap((field) => {
          const name = property(field);
          if (!name || field.type !== "ObjectProperty") return [];
          const result = shape(field.value);
          return result ? [{ name, ...result, line: field.loc?.start.line ?? 1 }] : [];
        })
      : [],
  );
}

function fails(node: Node) {
  if (node.type !== "IfStatement") return false;
  const body =
    node.consequent.type === "BlockStatement" ? node.consequent.body[0] : node.consequent;
  if (
    body?.type === "ReturnStatement" &&
    body.argument?.type === "NewExpression" &&
    body.argument.callee.type === "Identifier" &&
    body.argument.callee.name === "Response"
  ) {
    const options = body.argument.arguments[1];
    return (
      options?.type === "ObjectExpression" &&
      options.properties.some(
        (prop) =>
          prop.type === "ObjectProperty" &&
          property(prop) === "status" &&
          prop.value.type === "NumericLiteral" &&
          prop.value.value >= 400 &&
          prop.value.value < 600,
      )
    );
  }
  return (
    body?.type === "ThrowStatement" ||
    (body?.type === "ExpressionStatement" &&
      body.expression.type === "CallExpression" &&
      matchesPattern(body.expression.callee, "process.exit") &&
      body.expression.arguments[0]?.type === "NumericLiteral" &&
      body.expression.arguments[0].value !== 0)
  );
}

export function conditional(ancestors: Ancestors) {
  return ancestors.some(
    ({ node }) =>
      node.type === "IfStatement" ||
      node.type === "ConditionalExpression" ||
      node.type === "LogicalExpression" ||
      node.type === "SwitchCase",
  );
}

// Recognise a local secret guard like Umami's without retaining its rejected literal.
function localGuard(node: Node, parent: Node | undefined) {
  if (
    node.type !== "VariableDeclarator" ||
    node.id.type !== "Identifier" ||
    !node.init ||
    !readName(node.init) ||
    parent?.type !== "VariableDeclaration"
  )
    return;
  const name = node.id.name;
  return (statement: Node | undefined) => {
    if (statement?.type !== "IfStatement" || !fails(statement)) return;
    const left =
      statement.test.type === "LogicalExpression" && statement.test.operator === "||"
        ? statement.test.left
        : statement.test;
    if (left.type !== "UnaryExpression" || left.operator !== "!") return;
    if (left.argument.type === "Identifier" && left.argument.name === name)
      return "non-empty value";
    const call = left.argument;
    if (
      (call.type === "OptionalCallExpression" || call.type === "CallExpression") &&
      (call.callee.type === "OptionalMemberExpression" ||
        call.callee.type === "MemberExpression") &&
      call.callee.object.type === "Identifier" &&
      call.callee.object.name === name &&
      call.callee.property.type === "Identifier" &&
      call.callee.property.name === "trim"
    )
      return "non-blank value, review rejected placeholders";
  };
}

export function readEvidence(
  node: Node,
  ancestors: Ancestors,
  source: string,
  phase: Phase,
): InputEvidence {
  const parent = ancestors.at(-1)?.node;
  const outer = ancestors.at(-2)?.node;
  const base = { source, phase };
  if (
    parent?.type === "LogicalExpression" &&
    parent.left === node &&
    ["||", "??"].includes(parent.operator)
  )
    return { ...base, requirement: "optional", reason: "fallback" };
  if (
    parent?.type === "UnaryExpression" &&
    parent.operator === "!" &&
    outer?.type === "IfStatement" &&
    outer.test === parent &&
    fails(outer)
  )
    return {
      ...base,
      requirement: conditional(ancestors.slice(0, -2)) ? "conditional" : "required",
      reason: "missing value guard",
      shape: "non-empty value",
    };
  if (
    parent?.type === "NewExpression" &&
    parent.callee.type === "Identifier" &&
    parent.callee.name === "URL" &&
    parent.arguments.length === 1
  )
    return {
      ...base,
      requirement: conditional(ancestors) ? "conditional" : "required",
      reason: "URL constructor",
      shape: "absolute URL with a protocol",
    };
  if (parent?.type === "VariableDeclarator" && outer?.type === "VariableDeclaration") {
    const block = ancestors.at(-3)?.node;
    if (block?.type === "BlockStatement" || block?.type === "Program") {
      const format = localGuard(parent, outer)?.(block.body[block.body.indexOf(outer) + 1]);
      if (format)
        return {
          ...base,
          requirement: conditional(ancestors) ? "conditional" : "required",
          reason: "local validation guard",
          shape: format,
        };
    }
  }
  const initializer = parent?.type === "TSNonNullExpression" ? outer : parent;
  if (
    initializer?.type === "NewExpression" &&
    initializer.callee.type === "Identifier" &&
    initializer.callee.name === "Stripe"
  ) {
    return {
      ...base,
      reason: "Stripe client initialization",
      requirement: conditional(ancestors) ? "conditional" : "required",
      shape: "private API credential",
    };
  }
  const flag =
    parent?.type === "BinaryExpression" &&
    parent.right.type === "StringLiteral" &&
    ["true", "false"].includes(parent.right.value);
  const optional = parent?.type === "IfStatement" && parent.test === node && !fails(parent);
  return {
    ...base,
    reason: flag ? "feature flag" : "environment read",
    requirement: optional ? "optional" : conditional(ancestors) || flag ? "conditional" : "unknown",
    ...(flag ? { shape: BOOLEAN_STRING } : {}),
  };
}
