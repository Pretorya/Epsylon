import { isDeepStrictEqual } from "node:util";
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
  const executionWarning =
    kept && (!kept.enabled || kept.schedule !== spec.schedule)
      ? executionNotice(kept.enabled)
      : undefined;
  return { kept, duplicates, changed, executionWarning };
}

function executionNotice(enabled: boolean): string {
  return (
    (enabled ? "Dokploy reports an enabled schedule." : "Dokploy reports a paused schedule.") +
    " Execution is unverified. Check job history and S3 objects over two old schedule intervals. If the old job still runs, pause it with the original expression before editing or resuming."
  );
}

/** backup.update replaces enabled too. Refuse a stale snapshot instead of undoing a panel edit. */
async function verifyJobs(
  client: DokployClient,
  database: DokployPostgres,
  destinationId: string,
  expected: DokployBackup[],
) {
  const current = await client.findPostgres(database.id);
  if (
    !current ||
    current.id !== database.id ||
    current.serverId !== database.serverId ||
    current.environmentId !== database.environmentId ||
    current.externalPort !== null ||
    !isDeepStrictEqual(
      new Map(ownBackups(current, destinationId).map((job) => [job.id, job])),
      new Map(expected.map((job) => [job.id, job])),
    )
  ) {
    throw new DeployPrerequisiteError(
      "Cannot verify the Dokploy database and backup configuration. Check the job ID, destination, retention and enabled state. Pause or resume separately from schedule edits, then check job history and S3 over two old schedule intervals before retrying.",
    );
  }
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
  const { kept, duplicates, changed, executionWarning } = backupPlan(database, spec);
  const deleted: string[] = [];
  const base = {
    storage: spec.destinationId,
    schedule: spec.schedule,
    deleted,
    ...(executionWarning ? { executionWarning } : {}),
  };
  const verify = (job?: DokployBackup) =>
    verifyJobs(client, database, spec.destinationId, job ? [job, ...duplicates] : []);
  if (!kept || changed || duplicates.length) await verify(kept);
  if (kept === undefined) {
    const id = await createBackup(client, database, spec);
    await verify({
      id,
      destinationId: spec.destinationId,
      database: POSTGRES_DB,
      prefix: PREFIX,
      schedule: spec.schedule,
      enabled: true,
      keepLatestCount: spec.keepLast,
      serviceName: null,
      metadata: null,
    });
    return { uuid: id, action: "created", ...base };
  }
  if (changed) {
    if (!kept.enabled && kept.schedule !== spec.schedule) {
      // Cloud v0.32.0 can leave the old timer running after a combined edit (#245).
      // Reassert the pause at its original expression. Only the operator can resume it.
      await client.updateBackup(kept);
      await verify(kept);
    }
    const updated = { ...kept, schedule: spec.schedule, keepLatestCount: spec.keepLast };
    await client.updateBackup(updated);
    await verify(updated);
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
    ...(!schedule.enabled ? { executionWarning: executionNotice(false) } : {}),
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
