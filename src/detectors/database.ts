import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ManifestV1 } from "../manifest/schema.js";
import { scanEnv } from "./env-scan.js";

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
  /^(DATABASE_URL|POSTGRES_[A-Z0-9_]+|PGHOST|PGPORT|PGUSER|PGPASSWORD|PGDATABASE|PGSSLMODE)$/;

export function detectDatabase(cwd: string): DatabaseFragment {
  const usage = scanEnv(cwd);
  const envVarNames = [...new Set([...usage.declared, ...usage.referenced])]
    .filter((name) => POSTGRES_ENV_NAME.test(name))
    .sort();

  return {
    database: {
      postgres: {
        detected: envVarNames.length > 0 || hasPostgresPackage(cwd),
        hints: { envVarNames },
      },
    },
  };
}

function hasPostgresPackage(cwd: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as unknown;
  } catch {
    return false;
  }
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as { dependencies?: unknown; devDependencies?: unknown };
  return [record.dependencies, record.devDependencies].some((field) => {
    if (typeof field !== "object" || field === null) {
      return false;
    }
    return POSTGRES_PACKAGES.some((name) => Object.hasOwn(field, name));
  });
}
