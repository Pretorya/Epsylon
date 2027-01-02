import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { parse } from "@babel/parser";
import { type Node, traverse } from "@babel/types";
import {
  BUILD,
  INSTALL,
  packageScripts,
  scriptChain,
  scriptReferences,
} from "./package-scripts.js";
import { toolchainInput, workspacePackages } from "./stack.js";

const prismaDeploy = /\bprisma\s+migrate\s+deploy\b/;
const drizzleMigrate = /\bdrizzle-kit\s+migrate\b/;

/** Installing an ORM, generating the client or pushing a schema is not a migration history. */
export function migrationTools(cwd: string): ("prisma" | "drizzle")[] {
  const commands = [...packageScripts(cwd).values()];
  const tools: ("prisma" | "drizzle")[] = [];
  if (
    commands.some((command) => prismaDeploy.test(command)) ||
    ["prisma/migrations", "migrations"].some((dir) => {
      const folder = join(cwd, dir);
      return (
        existsSync(join(cwd, dir, "..", "schema.prisma")) &&
        existsSync(folder) &&
        readdirSync(folder, { withFileTypes: true }).some(
          (entry) => entry.isDirectory() && existsSync(join(folder, entry.name, "migration.sql")),
        )
      );
    })
  )
    tools.push("prisma");
  const folder = join(cwd, "drizzle");
  if (
    commands.some((command) => drizzleMigrate.test(command)) ||
    (existsSync(folder) &&
      readdirSync(folder).some(
        (file) => file.endsWith(".sql") || existsSync(join(folder, file, "migration.sql")),
      ))
  )
    tools.push("drizzle");
  return tools;
}

const change =
  /\b(?:prisma\s+(?:migrate\s+(?:deploy|dev|reset)|db\s+push)|drizzle-kit\s+(?:migrate|push))\b/;
const candidate = /(?:^|[/:._-])(?:migrat(?:e|ions?)|db[-_:]?(?:push|reset|deploy))(?=$|[/:._-])/i;

type Risk = "direct" | "conditional" | "unresolved";
export type MigrationRisk = { kind: Risk; path: string; action: string; operation?: "schema-push" };

export function migrationMessage(risk: MigrationRisk) {
  const reason = {
    direct: "runs a database change",
    conditional: "can silently skip a migration or change the database conditionally",
    unresolved: "may run a migration that could not be resolved statically",
  };
  return `${risk.path} ${reason[risk.kind]}. ${risk.action}`;
}

function finding(kind: Risk, path: string): MigrationRisk {
  const review = kind === "unresolved" ? "Review the referenced script. " : "";
  return {
    kind,
    path,
    action:
      review +
      "Remove database changes from the install/build chain. Keep client generation and next build. Set database.migrations in epsylon.yaml only after reviewing the deployment command. Never promote a push or reset. After init, use epsylon fix --migrations to check for a supported split.",
  };
}

/** Only inspect regular source files below the package, including extensionless tsx entries. */
function wrapper(cwd: string, name: string) {
  if (!/^[\w./-]+$/.test(name) || name.startsWith("/") || name.split("/").includes("..")) return;
  const path = posix.normalize(name);
  if (path.split("/").includes("node_modules")) return;
  let dir = cwd;
  for (const segment of path.split("/").slice(0, -1)) {
    dir = join(dir, segment);
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  }
  for (const suffix of /\.[cm]?[jt]sx?$/.test(path)
    ? [""]
    : [".ts", ".js", ".mjs", ".cjs", ".mts", ".cts", ".tsx", ".jsx"]) {
    const file = join(cwd, path + suffix);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.size <= 512 * 1024)
      return { path: path + suffix, text: readFileSync(file, "utf8") };
  }
}

function callName(node: Node) {
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression" && node.property.type === "Identifier")
    return node.property.name;
}

function literal(node: Node | undefined) {
  if (node?.type === "StringLiteral") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis[0]?.value.raw;
}

/** Extract only executable calls. A quoted example or log message is not a migration. */
function inspectWrapper(text: string) {
  let ast: ReturnType<typeof parse>;
  try {
    ast = parse(text, { sourceType: "unambiguous", plugins: ["typescript", "jsx"] });
  } catch {
    return;
  }
  const commands: string[] = [];
  const files: string[] = [];
  const migrators = new Set(["migrate"]);
  let conditional = false;
  let migration = false;
  let suspect = false;
  let opaque = false;
  traverse(ast, (node, ancestors) => {
    if (node.type === "ImportDeclaration") {
      if (node.source.value.startsWith(".")) files.push(node.source.value);
      if (node.source.value.endsWith("/migrator")) {
        for (const spec of node.specifiers)
          if (
            spec.type === "ImportSpecifier" &&
            spec.imported.type === "Identifier" &&
            spec.imported.name === "migrate"
          )
            migrators.add(spec.local.name);
      }
    }
    const guarded = () =>
      ancestors.some(
        ({ node }) =>
          node.type === "IfStatement" ||
          node.type === "ConditionalExpression" ||
          node.type === "LogicalExpression",
      );
    if (node.type === "ReturnStatement" && guarded()) conditional = true;
    if (node.type !== "CallExpression") return;
    const name = callName(node.callee);
    const first = literal(node.arguments[0]);
    if ((name === "require" || node.callee.type === "Import") && first?.startsWith("."))
      files.push(first);
    if (name === "exit" && guarded()) conditional = true;
    if (name && migrators.has(name)) {
      migration = true;
      if (guarded()) conditional = true;
    } else if (name && /^(?:run|apply|deploy)?migrat(e|ions?)$/i.test(name)) suspect = true;
    if (name && /^(?:exec(?:File)?|spawn|execa)(?:Sync)?$/.test(name)) {
      if (!first) {
        opaque = true;
        return;
      }
      const args = node.arguments[1];
      const cmd =
        args?.type === "ArrayExpression"
          ? [first, ...args.elements.map((el) => literal(el ?? undefined) ?? "")].join(" ")
          : first;
      commands.push(cmd);
      if (guarded()) conditional = true;
    }
  });
  return { commands, files, migration, conditional, suspect, opaque };
}

function packageRisks(
  cwd: string,
  prefix: string,
  hooks: string[],
  commands = packageScripts(cwd),
) {
  const risks: MigrationRisk[] = [];
  const seen = new Set<string>();
  function script(command: string, path: string, depth: number, conditional = false) {
    if (change.test(command)) {
      const risk = finding(conditional ? "conditional" : "direct", path);
      if (/\bprisma\s+db\s+push\b/.test(command)) {
        risk.operation = "schema-push";
        risk.action =
          "prisma db push writes the schema directly without applying a versioned SQL history. Never promote a push or reset. Keep the build blocked. Review the SQL history and verify a separate database.migrations job before replacing the install/build hook. Preserve client generation and next build.";
      }
      risks.push(risk);
    }
    for (const [, file] of command.matchAll(
      /(?:^|[\s;&|])(?:node|tsx|ts-node(?:-esm)?|bun)\s+(?:(?:--(?:loader|import|require)|-r)\s+\S+\s+|--[\w=-]+\s+)*["']?([\w./-]+)/g,
    )) {
      if (file) visit(file, path, depth + 1, conditional);
    }
    if (depth > 0 && depth < 12) {
      for (const ref of scriptReferences(command)) {
        const nested = commands.get(ref);
        if (nested && !seen.has(`script:${ref}`)) {
          seen.add(`script:${ref}`);
          script(nested, `${path} -> scripts.${ref}`, depth + 1, conditional);
        }
      }
    }
  }
  function visit(file: string, from: string, depth: number, conditional: boolean) {
    if (seen.has(file)) return;
    if (depth > 12 || seen.size >= 128) {
      risks.push(finding("unresolved", from));
      return;
    }
    const found = wrapper(cwd, file);
    if (!found) {
      if (candidate.test(file)) {
        const path = /^[\w./-]+$/.test(file) ? `${from} -> ${file}` : from;
        risks.push(finding("unresolved", path));
      }
      return;
    }
    if (seen.has(found.path)) return;
    seen.add(found.path);
    const path = `${from} -> ${found.path}`;
    const info = inspectWrapper(found.text);
    if (!info) {
      if (candidate.test(file) || change.test(found.text)) risks.push(finding("unresolved", path));
      return;
    }
    const before = risks.length;
    const guarded = conditional || info.conditional;
    if (info.migration) risks.push(finding(guarded ? "conditional" : "direct", path));
    for (const cmd of info.commands) script(cmd, path, depth, guarded);
    for (const dep of info.files)
      visit(posix.join(posix.dirname(found.path), dep), path, depth + 1, guarded);
    if (risks.length === before && (info.suspect || (info.opaque && candidate.test(path))))
      risks.push(finding("unresolved", path));
  }
  for (const { command, chain, references, truncated } of scriptChain(cwd, hooks, commands)) {
    const path = `${prefix}package.json ${chain.map((name) => `scripts.${name}`).join(" -> ")}`;
    script(command, path, 0);
    if (truncated) risks.push(finding("unresolved", path));
    for (const ref of references)
      if (candidate.test(ref) && !commands.has(ref) && !/\.[cm]?[jt]sx?$/.test(ref))
        risks.push(finding("unresolved", `${path} -> scripts.${ref}`));
  }
  return risks;
}

// Shared named scripts can be reached from multiple hooks. Re-run the same
// guard on the proposed local script graph before offering an approval.
export function remainingMigrationRisks(cwd: string, changes: Map<string, string | null>) {
  const commands = packageScripts(cwd);
  for (const [key, value] of changes) {
    if (value === null) commands.delete(key);
    else commands.set(key, value);
  }
  return packageRisks(cwd, "", [...INSTALL, ...BUILD], commands);
}

export function migrationRisks(cwd: string) {
  const risks = packageRisks(cwd, "", [...INSTALL, ...BUILD]);
  const tools = toolchainInput(cwd);
  const { dir, app } = tools;
  if (app && dir !== resolve(cwd)) {
    risks.push(...packageRisks(dir, "workspace root ", INSTALL));
    for (const dep of workspacePackages(cwd, tools))
      risks.push(...packageRisks(join(dir, dep.dir), `${dep.dir}/`, dep.hooks));
  }
  return risks;
}

export function buildScriptWarning(cwd: string) {
  const risks = migrationRisks(cwd);
  if (risks.length) return risks.map(migrationMessage).join(" ");
}
