import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { matchesPattern, type Node } from "@babel/types";
import { isPostgresUrl } from "../manifest/environment.js";
import { withoutComments } from "./env-scan.js";
import { parseSource } from "./javascript.js";

function fields(node: Node | undefined) {
  if (node?.type !== "ObjectExpression") return;
  const result = new Map<string, Node>();
  for (const p of node.properties) {
    if (p.type !== "ObjectProperty" || p.computed) return;
    const key =
      p.key.type === "Identifier"
        ? p.key.name
        : p.key.type === "StringLiteral"
          ? p.key.value
          : undefined;
    if (!key || result.has(key) || key === "__proto__") return;
    result.set(key, p.value);
  }
  return result;
}

function config(file: string, text: string, module: string) {
  const body = parseSource(file, text)?.program.body;
  const last = body?.at(-1);
  // Reject shadowed path/process bindings and configuration-time overrides.
  // Spliit optionally loads dotenv before exporting its config.
  let pathImport = false;
  for (const statement of body?.slice(0, -1) ?? []) {
    if (statement.type === "ImportDeclaration") {
      for (const binding of statement.specifiers) {
        if (binding.local.name === "process") return;
        if (binding.local.name === "path") {
          if (
            !/^(node:)?path$/.test(statement.source.value) ||
            binding.type !== "ImportDefaultSpecifier" ||
            statement.importKind === "type"
          )
            return;
          pathImport = true;
        }
      }
    } else if (
      statement.type !== "TryStatement" ||
      statement.start == null ||
      statement.end == null ||
      !/^try\s*\{\s*require\(["']dotenv["']\)\.config\(\);?\s*\}\s*catch\s*\{\s*\}$/.test(
        text.slice(statement.start, statement.end),
      )
    )
      return;
  }
  if (!pathImport && /\bpath\s*\./.test(text)) return;
  if (
    !body?.some(
      (s) =>
        s.type === "ImportDeclaration" &&
        s.source.value === module &&
        s.importKind !== "type" &&
        s.specifiers.some(
          (p) =>
            p.type === "ImportSpecifier" &&
            p.importKind !== "type" &&
            p.imported.type === "Identifier" &&
            p.imported.name === "defineConfig" &&
            p.local.name === "defineConfig",
        ),
    ) ||
    last?.type !== "ExportDefaultDeclaration"
  )
    return;
  const call = last.declaration;
  if (
    call.type !== "CallExpression" ||
    call.callee.type !== "Identifier" ||
    call.callee.name !== "defineConfig" ||
    call.arguments.length !== 1
  )
    return;
  return fields(call.arguments[0]);
}

function literal(node: Node | undefined) {
  if (node?.type === "StringLiteral") return node.value;
  if (
    node?.type === "CallExpression" &&
    matchesPattern(node.callee, "path.join") &&
    node.arguments.every((arg) => arg.type === "StringLiteral")
  )
    return node.arguments.map((arg) => arg.value).join("/");
}

// Accept only a chain of URL aliases actually supplied to the dedicated job.
function connection(node: Node | undefined, names: Set<string>): boolean {
  if (node?.type === "LogicalExpression" && node.operator === "??")
    return (
      connection(node.left, names) && (literal(node.right) === "" || connection(node.right, names))
    );
  return (
    node?.type === "MemberExpression" &&
    !node.computed &&
    matchesPattern(node.object, "process.env") &&
    node.property.type === "Identifier" &&
    names.has(node.property.name)
  );
}

export function migrationHistory(
  cwd: string,
  tool: "prisma" | "drizzle",
  aliases: string[],
  read: (path: string) => string | undefined,
) {
  const names = new Set(["DATABASE_URL", ...aliases.filter(isPostgresUrl)]);
  const files = entries(cwd, ".").filter((f) => f.startsWith(`${tool}.config.`));
  const file = files[0];
  if (files.length > 1 || (file && !/^(?:drizzle|prisma)\.config\.[cm]?[jt]s$/.test(file))) return;
  if (tool === "prisma") {
    const schema = read("prisma/schema.prisma");
    if (!schema || read("schema.prisma") !== undefined) return;
    const source = withoutComments(schema);
    const databases = [...source.matchAll(/\bdatasource\s+\w+\s*\{([^{}]*)\}/g)];
    const db = databases.length === 1 ? databases[0]?.[1] : undefined;
    if (!db || !/\bprovider\s*=\s*"postgresql"/.test(db)) return;
    if (file) {
      const settings = config(file, read(file) ?? "", "prisma/config");
      if (
        literal(settings?.get("schema")) !== "prisma/schema.prisma" ||
        literal(fields(settings?.get("migrations"))?.get("path")) !== "prisma/migrations" ||
        !connection(fields(settings?.get("datasource"))?.get("url"), names)
      )
        return;
    } else if (!/\burl\s*=\s*env\("DATABASE_URL"\)/.test(db) || /\bdirectUrl\s*=/.test(db)) return;
    const dir = "prisma/migrations";
    const lock = read(`${dir}/migration_lock.toml`);
    if (lock !== undefined && !/^provider\s*=\s*"postgresql"/m.test(lock)) return;
    const migrations = entries(cwd, dir).filter((name) => name !== "migration_lock.toml");
    if (
      !migrations.length ||
      !migrations.every(
        (name) => /^[\w.-]+$/.test(name) && read(`${dir}/${name}/migration.sql`)?.trim(),
      )
    )
      return;
    return {
      dir,
      count: migrations.length,
      customClient: /\bgenerator\s+\w+\s*\{[^{}]*\boutput\s*=/.test(source),
    };
  }
  if (!file) return;
  const settings = config(file, read(file) ?? "", "drizzle-kit");
  if (
    literal(settings?.get("dialect")) !== "postgresql" ||
    !connection(fields(settings?.get("dbCredentials"))?.get("url"), names)
  )
    return;
  const dir = settings?.has("out") ? literal(settings.get("out"))?.replace(/^\.\//, "") : "drizzle";
  if (dir !== "drizzle" && dir !== "migrations") return;
  return drizzleHistory(cwd, dir, read);
}

function entries(cwd: string, path: string) {
  const dir = join(cwd, path);
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(dir).sort();
}

export function drizzleHistory(
  cwd: string,
  dir: string,
  read: (path: string) => string | undefined,
) {
  const text = read(`${dir}/meta/_journal.json`);
  if (!text) return;
  let journal: { dialect?: unknown; entries?: unknown };
  try {
    journal = JSON.parse(text);
  } catch {
    return;
  }
  const filesSQL = entries(cwd, dir).filter((name) => name.endsWith(".sql"));
  if (
    journal?.dialect !== "postgresql" ||
    !Array.isArray(journal.entries) ||
    !filesSQL.length ||
    journal.entries.length !== filesSQL.length
  )
    return;
  const tags = new Set(filesSQL);
  for (const [i, entry] of journal.entries.entries()) {
    if (
      entry?.idx !== i ||
      (dir === "lib/db/migrations" &&
        (!Number.isSafeInteger(entry.when) || entry.when <= (journal.entries[i - 1]?.when ?? 0))) ||
      typeof entry.tag !== "string" ||
      !/^[\w.-]+$/.test(entry.tag) ||
      !tags.delete(`${entry.tag}.sql`) ||
      !read(`${dir}/${entry.tag}.sql`)?.trim()
    )
      return;
  }
  return { dir, count: filesSQL.length, customClient: false };
}
