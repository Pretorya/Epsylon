import { readdirSync } from "node:fs";
import { join } from "node:path";
import { isNodesEquivalent, matchesPattern, traverseFast } from "@babel/types";
import { parseSource } from "./javascript.js";
import { drizzleHistory } from "./migration-history.js";
import { packageScripts } from "./package-scripts.js";

// Match a complete program, including the exit codes, not snippets in comments,
// unrelated functions or unreachable branches. The job reuses the actual file.
const wrapper = `
import { config } from "dotenv";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
config({ path: ".env.local" });
const runMigrate = async () => {
  if (!process.env.POSTGRES_URL) {
    console.log("skip");
    process.exit(0);
  }
  const connection = postgres(process.env.POSTGRES_URL, { max: 1 });
  const db = drizzle(connection);
  console.log("start");
  const start = Date.now();
  await migrate(db, { migrationsFolder: "./lib/db/migrations" });
  const end = Date.now();
  console.log("duration", end - start, "ms");
  process.exit(0);
};
runMigrate().catch((err) => {
  console.error("failed");
  console.error(err);
  process.exit(1);
});
`;
const path = "lib/db/migrate.ts";
function migrationProgram(text: string) {
  const program = parseSource(path, text)?.program;
  if (!program) return;
  // Only ignore message text. Additional expressions or calls still change the tree.
  traverseFast(program, (node) => {
    if (
      node.type !== "CallExpression" ||
      !(matchesPattern(node.callee, "console.log") || matchesPattern(node.callee, "console.error"))
    )
      return;
    for (const arg of node.arguments) if (arg.type === "StringLiteral") arg.value = "";
  });
  return program;
}
const pattern = migrationProgram(wrapper);

export function conditionalDrizzle(cwd: string, read: (path: string) => string | undefined) {
  const build = packageScripts(cwd).get("build");
  if (
    build !== "tsx lib/db/migrate && next build" &&
    build !== "tsx lib/db/migrate.ts && next build"
  )
    return;
  const program = migrationProgram(read(path) ?? "");
  if (!program || !pattern || !isNodesEquivalent(program, pattern)) return;
  if (
    build.includes("migrate &&") &&
    readdirSync(join(cwd, "lib/db")).some(
      (name) => /^migrate(?:\.|$)/.test(name) && name !== "migrate.ts",
    )
  )
    return;
  // The wrapper resolves its own URL and folder. It never loads drizzle-kit.
  read("drizzle.config.ts");
  read("tsconfig.json");
  const history = drizzleHistory(cwd, "lib/db/migrations", read);
  if (!history) return;
  return `From the app root, tsx ${path} loads .env.local, logs timing and skips with exit 0 when POSTGRES_URL is missing or empty. Otherwise it awaits Drizzle migrate in ${history.dir} (${history.count} SQL) and exits 1 on error. Keep this exact wrapper as a separate pre-web job. Verify the managed POSTGRES_URL and SQL. A skip proves nothing and a failure blocks rollout. Keep next build without database changes.`;
}

// Advisory only. Finding both flags never authorizes removing validation.
export function checkDbAdvice(cwd: string, read: (path: string) => string | undefined) {
  if (packageScripts(cwd).get("check:db") !== "node scripts/check-db.js") return;
  const source = read("scripts/check-db.js");
  const program = parseSource("scripts/check-db.js", source ?? "")?.program;
  if (!program) return;
  let bypass = false;

  let fallback = false;
  let deployment = false;
  const checks = new Set<string>();
  traverseFast(program, (node) => {
    if (node.type === "IfStatement") {
      const first =
        node.consequent.type === "BlockStatement" ? node.consequent.body.at(-1) : node.consequent;
      if (
        matchesPattern(node.test, "process.env.SKIP_DB_CHECK") &&
        first?.type === "ExpressionStatement" &&
        first.expression.type === "CallExpression" &&
        matchesPattern(first.expression.callee, "process.exit") &&
        first.expression.arguments[0]?.type === "NumericLiteral" &&
        first.expression.arguments[0].value === 0
      )
        bypass = true;
      if (
        node.test.type === "UnaryExpression" &&
        node.test.operator === "!" &&
        matchesPattern(node.test.argument, "process.env.SKIP_DB_MIGRATION")
      ) {
        traverseFast(node.consequent, (child) => {
          if (
            child.type === "LogicalExpression" &&
            child.operator === "||" &&
            matchesPattern(child.left, "process.env.DIRECT_DATABASE_URL") &&
            matchesPattern(child.right, "process.env.DATABASE_URL")
          )
            fallback = true;
          if (
            child.type === "CallExpression" &&
            child.callee.type === "Identifier" &&
            child.callee.name === "execSync" &&
            child.arguments[0]?.type === "StringLiteral" &&
            child.arguments[0].value === "prisma migrate deploy"
          )
            deployment = true;
        });
      }
    }
    if (node.type === "Identifier") checks.add(node.name);
  });
  if (
    !bypass ||
    !deployment ||
    !fallback ||
    !checks.has("checkDatabaseVersion") ||
    !checks.has("checkConnection")
  )
    return;
  return "From the app root, scripts/check-db.js can exit successfully on SKIP_DB_CHECK. SKIP_DB_MIGRATION guards prisma migrate deploy (DIRECT_DATABASE_URL or DATABASE_URL, prisma/migrations). Preserve environment checks, client generation, connection and PostgreSQL version validation, order and failure exits. A bare migration job cannot prove equivalent validation or skip behavior. Keep the build blocked. Review both branches and verify that failed checks or a skipped migration cannot authorize rollout.";
}
