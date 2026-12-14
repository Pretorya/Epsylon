import { randomBytes } from "node:crypto";
import { POSTGRES_DB, POSTGRES_IMAGE, POSTGRES_USER } from "../../generators/docker.js";
import type { ManifestV1 } from "../../manifest/schema.js";
import { DeployFailedError, DeployPrerequisiteError } from "../errors.js";
import type { CoolifyPostgresBody } from "./client.js";
import type { ServiceEnv } from "./inputs.js";

/**
 * The standalone Coolify Postgres that `deploy` keeps beside the application (ADR-0011).
 * The password is generated here, sent to Coolify once, and never printed or stored by Epsylon.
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
  // Coolify's internal network has no TLS; libpq would otherwise try it first and may require it.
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

/** 32 random bytes, hex: no character that needs escaping in a URL. */
export function generateDatabasePassword(): string {
  return randomBytes(32).toString("hex");
}

/**
 * Variables `deploy` sets on the application: `DATABASE_URL`, every hinted name that holds a URL
 * (`POSTGRES_URL`, `POSTGRES_PRISMA_URL`, `POSTGRES_URL_NON_POOLING`…), and the hinted libpq or
 * Vercel names that hold one part. Sorted, without duplicates.
 */
export function connectionVariableNames(manifest: ManifestV1): string[] {
  const names = new Set<string>([DATABASE_URL]);
  for (const name of manifest.database.postgres.hints.envVarNames) {
    if (name.includes("URL") || Object.hasOwn(CONNECTION_PARTS, name)) {
      names.add(name);
    }
  }
  return [...names].sort();
}

/** Values for {@link connectionVariableNames}. Secret: Coolify shows them once. */
export function connectionEnv(
  manifest: ManifestV1,
  databaseUuid: string,
  password: string,
): ServiceEnv[] {
  const connection = { host: databaseUuid, password };
  const url = `postgres://${POSTGRES_USER}:${password}@${databaseUuid}:${POSTGRES_PORT}/${POSTGRES_DB}`;
  return connectionVariableNames(manifest).map((name) => ({
    key: name,
    value: CONNECTION_PARTS[name]?.(connection) ?? url,
    is_shown_once: true,
  }));
}

/** The connection variables belong to Epsylon's database: a value from the shell is a mistake. */
export function rejectSuppliedConnectionValues(manifest: ManifestV1, env: NodeJS.ProcessEnv): void {
  const supplied = connectionVariableNames(manifest).filter((name) => {
    const value = env[name];
    return value !== undefined && value !== "";
  });
  if (supplied.length > 0) {
    throw new DeployPrerequisiteError(
      `${supplied.join(", ")} ${supplied.length === 1 ? "is" : "are"} set in the environment or --env-file, but deploy sets ${supplied.length === 1 ? "it" : "them"} for the Coolify Postgres it keeps (ADR-0011). Unset ${supplied.length === 1 ? "it" : "them"} and deploy again. An external database is not supported yet.`,
    );
  }
}

export function postgresBody(
  manifest: ManifestV1,
  password: string,
  placement: {
    projectUuid: string;
    serverUuid: string;
    environmentName: string;
    environmentUuid: string | undefined;
  },
): CoolifyPostgresBody {
  const body: CoolifyPostgresBody = {
    name: databaseName(manifest),
    project_uuid: placement.projectUuid,
    server_uuid: placement.serverUuid,
    image: POSTGRES_IMAGE,
    postgres_user: POSTGRES_USER,
    postgres_password: password,
    postgres_db: POSTGRES_DB,
    is_public: false,
    instant_deploy: true,
  };
  if (placement.environmentUuid !== undefined) {
    body.environment_uuid = placement.environmentUuid;
  } else {
    body.environment_name = placement.environmentName;
  }
  return body;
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
