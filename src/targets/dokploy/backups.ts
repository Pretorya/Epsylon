import { POSTGRES_DB } from "../../generators/docker.js";
import { dokployBlock, manifestHost } from "../../manifest/host.js";
import type { ManifestV1 } from "../../manifest/schema.js";
import { requireBackupSchedule, requireEuBackup } from "../backups.js";
import { DeployPrerequisiteError } from "../errors.js";
import type { BackupChange, BackupStatus } from "../target.js";
import {
  DokployApiError,
  type DokployBackup,
  type DokployClient,
  type DokployPostgres,
} from "./client.js";

/**
 * The backup schedule `deploy` keeps on Epsylon's Dokploy Postgres (ADR-0012). It belongs to
 * Epsylon when it uploads to the destination named in `target.dokploy.backup`; the others are the
 * user's. Epsylon never reads the destination: Dokploy would return its secret key.
 */

export interface BackupSpec {
  destinationId: string;
  schedule: string;
  keepLast: number;
}

/** Folder of the dumps in the bucket. Dokploy adds the database's own name after it. */
const PREFIX = "epsylon";

/** Dokploy accepts any text as a schedule and never runs an invalid one. */
const CRON_FIELD = /^[\dA-Za-z*,/-]+$/;

/** The schedule from `target.dokploy.backup`, or `null` without one. Checked before any call. */
export function backupSpec(manifest: ManifestV1): BackupSpec | null {
  const backup = dokployBlock(manifest).backup;
  if (backup === undefined) {
    return null;
  }
  const host = manifestHost(manifest);
  const schedule = requireBackupSchedule(manifest, host, backup.schedule);
  if (!schedule.split(" ").every((field) => CRON_FIELD.test(field))) {
    throw new DeployPrerequisiteError(
      `${host.fields.backup}.schedule "${backup.schedule}" is not a cron expression.`,
    );
  }
  if (backup.keepLast <= 0) {
    throw new DeployPrerequisiteError(
      `${host.fields.backup}.keepLast must be a whole number of dumps above 0.`,
    );
  }
  requireEuBackup(manifest, host);
  return { destinationId: backup.destinationId, schedule, keepLast: backup.keepLast };
}

/**
 * Create, update or keep the schedule that uploads to the destination, and delete any second one
 * to the same destination. `enabled` is set only on create: a schedule the user paused stays
 * paused.
 */
export async function syncBackup(
  client: DokployClient,
  database: DokployPostgres,
  spec: BackupSpec,
): Promise<BackupChange> {
  const [kept, ...duplicates] = ownBackups(database, spec.destinationId);
  const deleted: string[] = [];
  for (const duplicate of duplicates) {
    await client.removeBackup(duplicate.id);
    deleted.push(duplicate.id);
  }
  const base = { storage: spec.destinationId, schedule: spec.schedule, deleted };
  if (kept === undefined) {
    const id = await createBackup(client, database, spec);
    return { uuid: id, action: "created", ...base };
  }
  if (kept.schedule === spec.schedule && kept.keepLatestCount === spec.keepLast) {
    return { uuid: kept.id, action: "unchanged", ...base };
  }
  await client.updateBackup({ ...kept, schedule: spec.schedule, keepLatestCount: spec.keepLast });
  return { uuid: kept.id, action: "updated", ...base };
}

/** Epsylon's schedule and its newest run, for `status`. */
export async function backupStatus(
  client: DokployClient,
  database: DokployPostgres,
  destinationId: string,
): Promise<BackupStatus> {
  const [schedule] = ownBackups(database, destinationId);
  if (schedule === undefined) {
    return { uuid: null, storage: destinationId, schedule: null, enabled: null, lastRun: null };
  }
  const [last] = await client.listBackupRuns(schedule.id);
  return {
    uuid: schedule.id,
    storage: destinationId,
    schedule: schedule.schedule,
    enabled: schedule.enabled,
    // Dokploy reports neither the size nor the file of a run.
    lastRun:
      last === undefined
        ? null
        : {
            status: RUN_STATUSES[last.status] ?? last.status,
            size: null,
            createdAt: last.createdAt,
            key: null,
          },
  };
}

/** The words `status` already uses for Coolify's runs. */
const RUN_STATUSES: Readonly<Record<string, string>> = { done: "success", error: "failed" };

function ownBackups(database: DokployPostgres, destinationId: string): DokployBackup[] {
  return database.backups.filter((backup) => backup.destinationId === destinationId);
}

async function createBackup(
  client: DokployClient,
  database: DokployPostgres,
  spec: BackupSpec,
): Promise<string> {
  try {
    return await client.createBackup({
      postgresId: database.id,
      destinationId: spec.destinationId,
      schedule: spec.schedule,
      keepLatestCount: spec.keepLast,
      database: POSTGRES_DB,
      prefix: PREFIX,
    });
  } catch (error) {
    if (error instanceof DokployApiError && /destination not found/i.test(error.message)) {
      throw new DeployPrerequisiteError(
        `No Dokploy S3 destination has the id "${spec.destinationId}" (target.dokploy.backup.destinationId). Create it in Dokploy (S3 Destinations), then deploy again.`,
      );
    }
    throw error;
  }
}
