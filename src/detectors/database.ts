import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isPostgresUrl } from "../manifest/environment.js";
import type { ManifestV1 } from "../manifest/schema.js";
import { scanEnv } from "./env-scan.js";
import { migrationTools } from "./migrations.js";

export type DatabaseFragment = Pick<ManifestV1, "database">;

const POSTGRES_PACKAGES = [
  "pg",
  "postgres",
  "pg-pool",
  "@vercel/postgres",
  "@neondatabase/serverless",
] as const;

/** Connection names this MVP treats as Postgres hints, including `DATABASE_URL`. */
const POSTGRES_ENV_NAME =
  /^(POSTGRES_(HOST|USER|PASSWORD|DATABASE|PORT|DB)|PGHOST|PGPORT|PGUSER|PGPASSWORD|PGDATABASE|PGSSLMODE)$/;

export function detectDatabase(cwd: string, usage = scanEnv(cwd)): DatabaseFragment {
  const envVarNames = [...new Set([...usage.declared, ...usage.application])]
    .filter((name) => isPostgresUrl(name) || POSTGRES_ENV_NAME.test(name))
    .sort();
  const packages = readPackages(cwd);
  const tools = migrationTools(cwd);
  const postgresSchema =
    tools.includes("prisma") &&
    ["prisma/schema.prisma", "schema.prisma"].some(
      (file) =>
        existsSync(join(cwd, file)) &&
        /\bprovider\s*=\s*"postgresql"/.test(readFileSync(join(cwd, file), "utf8")),
    );
  const detected =
    postgresSchema ||
    envVarNames.length > 0 ||
    POSTGRES_PACKAGES.some((name) => packages.has(name));
  const accelerate = usage.prismaAccelerate || packages.has("@prisma/extension-accelerate");

  return {
    database: {
      ...(detected && tools.length === 1 ? { migrations: tools[0] } : {}),
      ...(accelerate ? { prismaAccelerate: true } : {}),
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
