import { posix } from "node:path";
import { isFunction, matchesPattern, type Node, type Program, traverse } from "@babel/types";
import { isPostgresUrl } from "../manifest/environment.js";
import { type BuildInputs, readName } from "./build-inputs.js";
import { type DatabaseQuery, executionDetector, isQuery } from "./database-queries.js";
import {
  conditional,
  type InputEvidence,
  type Phase,
  readEvidence,
  schemaFields,
} from "./input-evidence.js";

type Timing = DatabaseQuery["phase"];
type Effect = {
  source: string;
  kind: "client" | "query" | "external-request" | "conditional-import" | "validation";
  evidence: string;
};
export type RouteEvidence = Effect & { route: string; phase: Timing; via: string };
type Module = {
  path: string;
  dependencies: Set<string>;
  imports: Map<string, { file: string; name: string }>;
  effects: Map<string, Effect[]>;
  variables: Map<string, { name: string; read: InputEvidence }[]>;
  calls: { name: string; source: string; phase: Timing }[];
  route: string | undefined;
};

export function routeName(path: string) {
  const match = /^(?:src\/)?(app|pages)\/(.+)\.[jt]sx?$/.exec(path);
  if (!match?.[2]) return;
  const parts = match[2].split("/");
  if (match[1] === "app") {
    if (!["page", "layout", "route"].includes(parts.pop() ?? "")) return;
  } else if (parts.at(-1) === "index") parts.pop();
  return `/${parts.filter((p) => !p.startsWith("@") && !/^\(.+\)$/.test(p)).join("/")}`;
}

function effect(node: Node, source: string): Effect | undefined {
  if (isQuery(node))
    return { source, kind: "query", evidence: "Database call in a referenced module" };
  if (node.type !== "CallExpression" && node.type !== "NewExpression") return;
  const callee = node.callee;
  if (
    (callee.type === "Identifier" &&
      ["PrismaClient", "Pool", "postgres", "drizzle"].includes(callee.name)) ||
    matchesPattern(callee, "pg.Client") ||
    matchesPattern(callee, "pg.Pool")
  )
    return {
      source,
      kind: "client",
      evidence: "Database client initialization alone does not establish a query",
    };
  if (
    matchesPattern(callee, "stripe.prices.list") ||
    matchesPattern(callee, "stripe.products.list")
  )
    return {
      source,
      kind: "external-request",
      evidence: "Stripe pricing API call, separate from database access",
    };
  const arg = node.arguments[0];
  if (
    callee.type === "Import" &&
    arg?.type === "StringLiteral" &&
    /(?:^|\/)(?:db|database|prisma|drizzle)(?:[./]|$)/.test(arg.value)
  )
    return {
      source,
      kind: "conditional-import",
      evidence: "Dynamic database import, execution and reads are unverified",
    };
}

// Resolve only in the scanned set. Never open a path taken from source code.
function imported(modules: Map<string, Module>, from: string, file: string) {
  const paths = file.startsWith(".")
    ? [posix.join(posix.dirname(from), file)]
    : file.startsWith("@/")
      ? [file.slice(2), `src/${file.slice(2)}`]
      : [];
  const found = paths.flatMap((p) => [p, `${p}/index`].filter((k) => modules.has(k)));
  return found.length === 1 ? found[0] : undefined;
}
function key(path: string) {
  return path.replace(/\.[cm]?[jt]sx?$/, "");
}

export class SourceReview {
  readonly routes = new Set<string>();
  readonly inputs = new Map<string, InputEvidence[]>();
  readonly dynamic = new Set<string>();
  readonly prismaQueries = new Set<string>();
  private modules = new Map<string, Module>();
  private direct: RouteEvidence[] = [];

  add(name: string, read: InputEvidence) {
    const list = this.inputs.get(name) ?? [];
    list.push(read);
    this.inputs.set(name, list);
  }

  scripts(inputs: BuildInputs, prefix = "") {
    for (const [name, input] of inputs) {
      this.add(name, {
        source: prefix + input.source,
        phase: "build",
        requirement: input.confidence === "confirmed" ? "required" : "unknown",
        reason: input.reason,
      });
    }
  }

  inspect(path: string, program: Program, build: boolean, prefix: string) {
    const route = prefix ? undefined : routeName(path);
    if (route) this.routes.add(route);
    const mod: Module = {
      path,
      dependencies: new Set(),
      imports: new Map(),
      effects: new Map(),
      variables: new Map(),
      calls: [],
      route,
    };
    const schemas = new Map<string, Node>();
    const timing = executionDetector(program, path, build);
    const startup = /^(src\/)?instrumentation\.[jt]s$/.test(path);
    const modulePath = prefix + path;
    const declared = new Set<string>();
    const initializers = new Set<string>();
    // A previous successful early exit makes later build checks conditional.
    const skip = build
      ? program.body.find(
          (s) =>
            s.type === "IfStatement" &&
            s.consequent.type === "BlockStatement" &&
            s.consequent.body.some(
              (b) =>
                b.type === "ExpressionStatement" &&
                b.expression.type === "CallExpression" &&
                matchesPattern(b.expression.callee, "process.exit") &&
                b.expression.arguments[0]?.type === "NumericLiteral" &&
                b.expression.arguments[0].value === 0,
            ),
        )?.end
      : undefined;
    for (const s of program.body) {
      if (s.type === "ImportDeclaration" && s.importKind !== "type") {
        const file = key(s.source.value);
        if (!s.specifiers.length) mod.dependencies.add(file);
        for (const spec of s.specifiers) {
          if (spec.type === "ImportSpecifier" && spec.importKind === "type") continue;
          mod.dependencies.add(file);
          mod.imports.set(spec.local.name, {
            file,
            name:
              spec.type === "ImportSpecifier" && spec.imported.type === "Identifier"
                ? spec.imported.name
                : "default",
          });
        }
      }
      if (s.type === "VariableDeclaration" && s.kind === "const")
        for (const { id, init } of s.declarations)
          if (id.type === "Identifier" && init) schemas.set(id.name, init);
    }
    const here = (node: Node) => `${modulePath}:${node.loc?.start.line ?? 1}`;
    traverse(program, (node, ancestors) => {
      if (
        node.type !== "CallExpression" &&
        node.type !== "TaggedTemplateExpression" &&
        node.type !== "MemberExpression" &&
        node.type !== "NewExpression" &&
        node.type !== "VariableDeclarator"
      )
        return;
      const source = here(node);
      const fn = ancestors.findLast((a) => isFunction(a.node))?.node;
      const parent = ancestors.find(
        (a) => a.node.type === "VariableDeclarator" && a.node.init === fn,
      )?.node;
      const owner = !fn
        ? ""
        : ancestors.some(
              (a) => a.node.type === "ExportDefaultDeclaration" && a.node.declaration === fn,
            )
          ? "default"
          : fn.type === "FunctionDeclaration" && fn.id
            ? fn.id.name
            : parent?.type === "VariableDeclarator" && parent.id.type === "Identifier"
              ? parent.id.name
              : "?";
      const when = timing(node, ancestors).phase;
      const handler = owner === "GET" && /\/route\.[jt]s$/.test(path) && when === "uncertain";
      const phase: Phase = build
        ? "build"
        : startup || when === "runtime" || handler
          ? "runtime"
          : when === "prerender"
            ? "build"
            : fn
              ? "unknown"
              : "shared";
      const effects = mod.effects.get(owner) ?? [];
      const record = (item: Effect) => {
        if (route && item.kind === "query") return; // Direct queries have detailed timing evidence.
        if (route && fn) {
          this.direct.push({
            ...item,
            route,
            phase: item.kind === "conditional-import" ? "uncertain" : when,
            via: path,
          });
          return;
        }
        effects.push(item);
        mod.effects.set(owner, effects);
      };
      if (node.type === "CallExpression") {
        if (!fn && node.callee.type === "Identifier") initializers.add(node.callee.name);
        if (node.callee.type === "Identifier" && (route || startup))
          mod.calls.push({ name: node.callee.name, source, phase: startup ? "runtime" : when });
        if (
          node.callee.type === "Identifier" &&
          node.callee.name === "checkMissing" &&
          build &&
          node.arguments[0]?.type === "ArrayExpression"
        )
          for (const arg of node.arguments[0].elements)
            if (arg?.type === "StringLiteral" && /^[A-Z_]\w*$/.test(arg.value))
              this.add(arg.value, {
                source,
                phase,
                requirement:
                  conditional(ancestors) || (skip && (node.start ?? 0) > skip)
                    ? "conditional"
                    : "required",
                reason: "build validation",
              });
        for (const field of schemaFields(node, schemas)) {
          declared.add(field.name);
          const location = `${modulePath}:${field.line}`;
          if (!field.optional && isPostgresUrl(field.name))
            record({
              source: location,
              kind: "validation",
              evidence: `${field.name} schema validation alone does not establish connectivity`,
            });
          this.add(field.name, {
            source: location,
            phase: field.name.startsWith("NEXT_PUBLIC_") ? "build" : phase,
            requirement: field.optional
              ? "optional"
              : conditional(ancestors) || (skip && (node.start ?? 0) > skip)
                ? "conditional"
                : "required",
            shape: field.shape,
            reason: "environment schema",
          });
        }
      }
      const observation = effect(node, source);
      if (observation) {
        record(observation);
        if (observation.kind === "query") {
          const call =
            node.type === "TaggedTemplateExpression"
              ? node.tag
              : node.type === "CallExpression"
                ? node.callee
                : undefined;
          if (call && matchesPattern(call, "prisma", true)) this.prismaQueries.add(source);
        }
      }
      if (
        node.type === "VariableDeclarator" &&
        node.init &&
        matchesPattern(node.init, "process.env") &&
        node.id.type === "ObjectPattern"
      ) {
        for (const prop of node.id.properties) {
          if (prop.type === "ObjectProperty" && !prop.computed && prop.key.type === "Identifier")
            this.add(prop.key.name, {
              phase,
              source,
              requirement: prop.value.type === "AssignmentPattern" ? "optional" : "unknown",
              reason: "destructured environment read",
            });
          else this.dynamic.add(source);
        }
      }
      if (node.type !== "MemberExpression") return;
      const name = readName(node);
      if (!name) {
        if (
          node.computed &&
          (matchesPattern(node.object, "process.env") ||
            matchesPattern(node.object, "import.meta.env"))
        )
          this.dynamic.add(source);
        return;
      }
      const p = ancestors.at(-1)?.node;
      if (p?.type === "AssignmentExpression" && p.left === node && p.operator === "=") return;
      if (
        declared.has(name) &&
        ancestors.some(
          (a) =>
            a.node.type === "ObjectProperty" &&
            a.node.key.type === "Identifier" &&
            a.node.key.name === "runtimeEnv",
        )
      )
        return;
      const read = readEvidence(
        node,
        ancestors,
        source,
        name.startsWith("NEXT_PUBLIC_") ? "build" : phase,
      );
      if (skip && (node.start ?? 0) > skip && read.requirement === "required")
        read.requirement = "conditional";
      if (isPostgresUrl(name) && read.requirement === "required")
        record({
          source,
          kind: "validation",
          evidence: `${name} validation alone does not establish connectivity`,
        });
      if (
        !fn &&
        !build &&
        read.reason === "environment read" &&
        !name.startsWith("NEXT_PUBLIC_") &&
        !/(?:^|\/)env\./.test(path)
      )
        read.phase = "unknown";
      if (fn && !route && !build && !prefix) {
        const list = mod.variables.get(owner) ?? [];
        list.push({ name, read });
        mod.variables.set(owner, list);
      }
      this.add(name, read);
    });
    // A module-level helper call may run during both collection and server startup.
    for (const owner of initializers)
      for (const { read } of mod.variables.get(owner) ?? [])
        if (read.phase === "unknown") read.phase = "shared";
    if (!prefix) this.modules.set(key(path), mod);
  }

  // Follow static module initialization separately from explicitly invoked helpers.
  // Importing a function does not execute its body.
  linked(): RouteEvidence[] {
    const result: RouteEvidence[] = [...this.direct];
    for (const [path, mod] of this.modules) {
      if (!mod.route && !/^(?:src\/)?instrumentation$/.test(path)) continue;
      const seen = new Set<string>();
      const visit = (file: string, owner: string, phase: Timing, via: string, depth: number) => {
        if (depth > 4 || seen.size >= 128) return;
        const id = `${file}:${owner}:${phase}`;
        const target = this.modules.get(file);
        if (!target || seen.has(id)) return;
        seen.add(id);
        if (mod.route)
          for (const item of target.effects.get(owner) ?? []) {
            result.push({
              ...item,
              phase: item.kind === "conditional-import" ? "uncertain" : phase,
              route: mod.route,
              via,
            });
          }
        for (const { name, read } of target.variables.get(owner) ?? []) {
          if (read.phase === "unknown" && phase !== "uncertain")
            this.add(name, {
              ...read,
              phase: phase === "runtime" ? "runtime" : "build",
              reason: `${read.reason} called from ${via}`,
            });
        }
        if (owner) return;
        for (const dep of target.dependencies) {
          const linked = imported(this.modules, file, dep);
          if (linked) visit(linked, "", "build-query", via, depth + 1);
        }
      };
      visit(path, "", "build-query", mod.path, 0);
      for (const call of mod.calls) {
        const ref = mod.imports.get(call.name);
        const file = ref ? imported(this.modules, path, ref.file) : path;
        if (file) visit(file, ref?.name ?? call.name, call.phase, call.source, 0);
      }
    }
    return result;
  }
}
