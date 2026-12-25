import { randomBytes } from "node:crypto";
import { POSTGRES_DB, POSTGRES_USER } from "../generators/docker.js";
import { DIRECT_URL_NAMES, isPostgresUrl } from "../manifest/environment.js";
import { postgresMajor } from "../manifest/postgres.js";
import type { ManifestV1 } from "../manifest/schema.js";
import { DeployFailedError, DeployPrerequisiteError } from "./errors.js";
import type { DriftItem } from "./target.js";

/**
 * The standalone Postgres that `deploy` keeps beside the application (ADR-0011): what does not
 * depend on the host. The password is generated here, sent to the host once, and never printed or
 * stored by Epsylon.
 */

const POSTGRES_PORT = "5432";

/** Always set, whatever the scan found: the generated app and `MIGRATION.md` use it. */
const DATABASE_URL = "DATABASE_URL";

/** Hinted names that hold one part of the connection rather than a URL. */
const CONNECTION_PARTS: Readonly<Record<string, (c: Connection) => string>> = {
  PGHOST: (c) => c.host,
  PGPORT: () => POSTGRES_PORT,
  PGUSER: () => POSTGRES_USER,
  PGPASSWORD: (c) => c.password,
  PGDATABASE: () => POSTGRES_DB,
  // The host's internal network has no TLS; libpq would otherwise try it first and may require it.
  PGSSLMODE: () => "disable",
  POSTGRES_HOST: (c) => c.host,
  POSTGRES_USER: () => POSTGRES_USER,
  POSTGRES_PASSWORD: (c) => c.password,
  POSTGRES_DATABASE: () => POSTGRES_DB,
};

interface Connection {
  host: string;
  password: string;
}

/** `<project.name>-postgres`. */
export function databaseName(manifest: ManifestV1): string {
  return `${manifest.project.name}-postgres`;
}

/** Missing image information from older APIs only blocks an explicit version request. */
export function postgresVersionDrift(
  manifest: ManifestV1,
  id: string,
  actual: number | null,
): DriftItem[] {
  const expected = postgresMajor(manifest);
  if (actual === expected || (actual === null && manifest.database.postgres.major === undefined))
    return [];
  const found = actual === null ? "has no identifiable Postgres major" : `uses Postgres ${actual}`;
  return [
    {
      kind: "database-version",
      item: id,
      detail: `Database ${id} ${found}. Expected Postgres ${expected} from database.postgres.major. Check the host image and match the manifest to the existing database. Epsylon never upgrades it.`,
    },
  ];
}

export function requirePostgresVersion(
  manifest: ManifestV1,
  id: string,
  actual: number | null,
): void {
  const [difference] = postgresVersionDrift(manifest, id, actual);
  if (difference) throw new DeployPrerequisiteError(difference.detail);
}

/** 32 random bytes, hex: no character that needs escaping in a URL. */
export function generateDatabasePassword(): string {
  return randomBytes(32).toString("hex");
}

/**
 * Variables `deploy` sets on the application: `DATABASE_URL`, known primary aliases, and hinted libpq or
 * Vercel names that hold one part. Sorted, without duplicates.
 */
export function connectionVariableNames(manifest: ManifestV1): string[] {
  const names = new Set<string>([DATABASE_URL]);
  for (const name of manifest.database.postgres.hints.envVarNames) {
    if (isPostgresUrl(name) || Object.hasOwn(CONNECTION_PARTS, name)) {
      names.add(name);
    }
  }
  // Older manifests listed the new aliases as ordinary variables without a database hint.
  for (const { name } of manifest.environment.variables) {
    if (DIRECT_URL_NAMES.has(name)) names.add(name);
  }
  return [...names].sort();
}

/** Values for {@link connectionVariableNames}, by name. Secret. `host` is the database's hostname. */
export function connectionValues(
  manifest: ManifestV1,
  host: string,
  password: string,
): Map<string, string> {
  const connection = { host, password };
  const url = `postgres://${POSTGRES_USER}:${password}@${host}:${POSTGRES_PORT}/${POSTGRES_DB}`;
  return new Map(
    connectionVariableNames(manifest).map((name) => [
      name,
      CONNECTION_PARTS[name]?.(connection) ?? url,
    ]),
  );
}

/** The connection variables belong to Epsylon's database: a value from the shell is a mistake. */
export function rejectSuppliedConnectionValues(
  manifest: ManifestV1,
  env: NodeJS.ProcessEnv,
  hostLabel: string,
): void {
  const supplied = connectionVariableNames(manifest).filter((name) => {
    const value = env[name];
    return value !== undefined && value !== "";
  });
  if (supplied.length > 0) {
    throw new DeployPrerequisiteError(
      `${supplied.join(", ")} ${supplied.length === 1 ? "is" : "are"} set in the environment or --env-file, but deploy sets ${supplied.length === 1 ? "it" : "them"} for the ${hostLabel} Postgres it keeps (ADR-0011). Unset ${supplied.length === 1 ? "it" : "them"} and deploy again. An external database is not supported yet.`,
    );
  }
}

/** Runs `send` and takes `secret` out of any error message before it reaches the user. */
export async function withSecretHidden<T>(secret: string, send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (error instanceof Error && error.message.includes(secret)) {
      const message = error.message.replaceAll(secret, "[redacted]");
      throw error instanceof DeployPrerequisiteError
        ? new DeployPrerequisiteError(message, error.serviceUuid)
        : new DeployFailedError(message, (error as DeployFailedError).serviceUuid);
    }
    throw error;
  }
}
