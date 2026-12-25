import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isPostgresUrl } from "../manifest/environment.js";
import type { ManifestV1 } from "../manifest/schema.js";
import { type EnvUsage, scanEnv } from "./env-scan.js";
import { migrationTools } from "./migrations.js";

export type DatabaseFragment = Pick<ManifestV1, "database">;

const POSTGRES_PACKAGES = [
  "pg",
  "postgres",
  "pg-pool",
  "@vercel/postgres",
  "@neondatabase/serverless",
  "@prisma/adapter-pg",
  "@prisma/adapter-neon",
] as const;

/** Connection names this MVP treats as Postgres hints, including `DATABASE_URL`. */
const POSTGRES_ENV_NAME =
  /^(POSTGRES_(HOST|USER|PASSWORD|DATABASE|PORT|DB)|PGHOST|PGPORT|PGUSER|PGPASSWORD|PGDATABASE|PGSSLMODE)$/;

const MYSQL_PACKAGES = [
  "mysql",
  "mysql2",
  "mariadb",
  "@planetscale/database",
  "@prisma/adapter-mariadb",
  "@prisma/adapter-planetscale",
];
const SQLITE_PACKAGES = [
  "sqlite",
  "sqlite3",
  "better-sqlite3",
  "@libsql/client",
  "@prisma/adapter-better-sqlite3",
  "@prisma/adapter-libsql",
  "@prisma/adapter-d1",
  "sql.js",
];

export function detectDatabase(cwd: string, usage = scanEnv(cwd)): DatabaseFragment {
  return { database: inspectDatabase(cwd, usage).database };
}

/** Explicit ORM settings outrank installed drivers. A generic URL is the last fallback. */
export function inspectDatabase(
  cwd: string,
  usage: EnvUsage,
): DatabaseFragment & { unsupported: string[]; urlOnly: boolean } {
  const envVarNames = [...new Set([...usage.declared, ...usage.application])]
    .filter((name) => isPostgresUrl(name) || POSTGRES_ENV_NAME.test(name))
    .sort();
  const packages = readPackages(cwd);
  const tools = migrationTools(cwd);
  const providers = usage.databaseProviders;
  const uses = (names: readonly string[]) => names.some((name) => packages.has(name));
  const unsupported: string[] = [];
  if (providers.has("mysql") || (!providers.size && uses(MYSQL_PACKAGES)))
    unsupported.push("MySQL");
  if (
    providers.has("sqlite") ||
    providers.has("turso") ||
    providers.has("libsql") ||
    (!providers.size && uses(SQLITE_PACKAGES))
  )
    unsupported.push("SQLite");
  const postgres = providers.has("postgresql") || uses(POSTGRES_PACKAGES);
  const detected = unsupported.length === 0 && (postgres || envVarNames.length > 0);
  const accelerate = usage.prismaAccelerate || packages.has("@prisma/extension-accelerate");

  return {
    unsupported,
    urlOnly: detected && !postgres && envVarNames.length === 1 && envVarNames[0] === "DATABASE_URL",
    database: {
      ...(detected && tools.length === 1 ? { migrations: tools[0] } : {}),
      ...(accelerate && !unsupported.length ? { prismaAccelerate: true } : {}),
      postgres: {
        detected,
        hints: { envVarNames },
      },
    },
  };
}

function readPackages(cwd: string): Set<string> {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as unknown;
  } catch {
    return new Set();
  }
  if (typeof value !== "object" || value === null) {
    return new Set();
  }
  const record = value as { dependencies?: unknown; devDependencies?: unknown };
  return new Set(
    [record.dependencies, record.devDependencies].flatMap((field) =>
      typeof field === "object" && field !== null ? Object.keys(field) : [],
    ),
  );
}
