import { POSTGRES_DB, POSTGRES_USER } from "../../generators/docker.js";
import { dokployBlock } from "../../manifest/host.js";
import { postgresImage, postgresMajor } from "../../manifest/postgres.js";
import type { ManifestV1 } from "../../manifest/schema.js";
import { DeployFailedError, DeployPrerequisiteError } from "../errors.js";
import {
  databaseName,
  generateDatabasePassword,
  requirePostgresVersion,
  withSecretHidden,
} from "../postgres.js";
import type { DokployClient, DokployPostgres } from "./client.js";
import { appNameFor } from "./inputs.js";

/**
 * The standalone Postgres that `deploy` keeps beside the application (ADR-0011, ADR-0012). It
 * joins `dokploy-network`, like the application, which reaches it at its `appName`.
 */

/**
 * The database saved in the manifest, or `null` when there is none yet. Reads only. Throws when it
 * is gone or no longer private: Epsylon never changes or deletes an existing database.
 */
export async function savedDatabase(
  client: DokployClient,
  manifest: ManifestV1,
): Promise<DokployPostgres | null> {
  const id = dokployBlock(manifest).postgresId ?? null;
  if (id === null) {
    return null;
  }
  const database = await client.findPostgres(id);
  if (database === null) {
    throw new DeployPrerequisiteError(
      `Dokploy database ${id} (target.dokploy.postgresId) was not found. Set it to null to create a new, empty database, then import your data (MIGRATION.md).`,
    );
  }
  if (database.externalPort !== null) {
    throw new DeployPrerequisiteError(
      `Dokploy database ${id} is published on port ${database.externalPort}. Remove its external port in Dokploy, then deploy again.`,
    );
  }
  if (database.serverId !== null) {
    throw new DeployPrerequisiteError(
      `Dokploy database ${id} runs on a remote server, which epsylon does not support.`,
    );
  }
  requirePostgresVersion(manifest, id, database.major);
  return database;
}

/** Creates the database, private. It does not run until {@link startDatabase}. */
export async function createDatabase(
  client: DokployClient,
  manifest: ManifestV1,
  environmentId: string,
): Promise<DokployPostgres> {
  const password = generateDatabasePassword();
  const name = databaseName(manifest);
  return await withSecretHidden(password, () =>
    client.createPostgres({
      name,
      appName: appNameFor(name),
      environmentId,
      databaseName: POSTGRES_DB,
      databaseUser: POSTGRES_USER,
      databasePassword: password,
      // Dokploy derives the versioned PGDATA mount from this official tag (ADR-0011).
      dockerImage: postgresImage(postgresMajor(manifest)),
    }),
  );
}

/** Starts a database that does not run: a new one, or one whose start failed. */
export async function startDatabase(
  client: DokployClient,
  database: DokployPostgres,
): Promise<void> {
  if (database.status !== "idle" && database.status !== "error") {
    return;
  }
  try {
    await client.startPostgres(database.id);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "request failed";
    throw new DeployFailedError(`Dokploy database ${database.id} did not start: ${detail}`);
  }
}
