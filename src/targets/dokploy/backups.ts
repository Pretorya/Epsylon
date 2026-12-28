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
  runStatus,
} from "./client.js";
import { isCronExpression } from "./inputs.js";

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

/** The schedule from `target.dokploy.backup`, or `null` without one. Checked before any call. */
export function backupSpec(manifest: ManifestV1): BackupSpec | null {
  const backup = dokployBlock(manifest).backup;
  if (backup === undefined) {
    return null;
  }
  const host = manifestHost(manifest);
  const schedule = requireBackupSchedule(manifest, host, backup.schedule);
  if (!isCronExpression(schedule)) {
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

export function backupPlan(database: DokployPostgres | null, spec: BackupSpec) {
  const [kept, ...duplicates] = database ? ownBackups(database, spec.destinationId) : [];
  const changed =
    !!kept && (kept.schedule !== spec.schedule || kept.keepLatestCount !== spec.keepLast);
  return { kept, duplicates, changed };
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
  const { kept, duplicates, changed } = backupPlan(database, spec);
  const deleted: string[] = [];
  const base = { storage: spec.destinationId, schedule: spec.schedule, deleted };
  if (kept === undefined) {
    const id = await createBackup(client, database, spec);
    return { uuid: id, action: "created", ...base };
  }
  if (changed) {
    await client.updateBackup({ ...kept, schedule: spec.schedule, keepLatestCount: spec.keepLast });
  }
  // Keep the other jobs intact if Dokploy refuses the update.
  for (const duplicate of duplicates) {
    await client.removeBackup(duplicate.id);
    deleted.push(duplicate.id);
  }
  return { uuid: kept.id, action: changed ? "updated" : "unchanged", ...base };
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
            status: runStatus(last.status),
            size: null,
            createdAt: last.createdAt,
            key: null,
          },
  };
}

/** The schedules of `database` that upload to the manifest's destination: Epsylon's. */
export function ownBackups(database: DokployPostgres, destinationId: string): DokployBackup[] {
  if (database.backups === null)
    throw new DeployPrerequisiteError(
      "Dokploy postgres.one did not return the backup list. Check backup read permissions before retrying.",
    );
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
