import { coolifyBlock } from "../../manifest/host.js";
import type { ManifestV1 } from "../../manifest/schema.js";
import { isEuDestination } from "../../rules/evaluators/declared.js";
import { DeployPrerequisiteError } from "../errors.js";
import type { BackupChange, BackupStatus } from "../target.js";
import type { CoolifyBackupBody, CoolifyClient, CoolifyS3Storage } from "./client.js";

/**
 * The backup schedule `deploy` keeps on Epsylon's Coolify Postgres (ADR-0011). It belongs to
 * Epsylon when it uploads to the storage named in `target.coolify.backup`; schedules to other
 * storages, and local-only ones, are the user's. Epsylon never creates or changes the storage.
 */

export interface BackupSpec {
  /** As written in the manifest: a storage name or uuid. */
  storage: string;
  /** Five fields, single spaces. */
  schedule: string;
  retentionDays: number;
}

/**
 * The schedule from `target.coolify.backup`, or `null` without one. Throws `DEPLOY_PREREQUISITE`
 * before any call on an invalid block, or a destination region that is missing or not in the EU.
 */
export function backupSpec(manifest: ManifestV1): BackupSpec | null {
  const backup = coolifyBlock(manifest).backup;
  if (backup === undefined) {
    return null;
  }
  if (!manifest.database.postgres.detected) {
    throw new DeployPrerequisiteError(
      "target.coolify.backup is set, but no Postgres was detected, so there is no Coolify database to back up. Remove the block, or run epsylon init --update if the app now uses Postgres.",
    );
  }
  const schedule = backup.schedule.trim().split(/\s+/).join(" ");
  if (schedule.split(" ").length !== 5) {
    throw new DeployPrerequisiteError(
      `target.coolify.backup.schedule "${backup.schedule}" is not five cron fields.`,
    );
  }
  if (!Number.isInteger(backup.retentionDays) || backup.retentionDays <= 0) {
    throw new DeployPrerequisiteError(
      "target.coolify.backup.retentionDays must be a whole number of days above 0.",
    );
  }
  const region = manifest.compliance.backup?.destinationRegion ?? null;
  if (region === null || region === "") {
    throw new DeployPrerequisiteError(
      "target.coolify.backup is set, but compliance.backup.destinationRegion is not. Declare where the bucket is (an EU country code such as FR, or a region such as eu-west-3 or fr-par): deploy only sends backups to the EU.",
    );
  }
  if (!isEuDestination(region)) {
    throw new DeployPrerequisiteError(
      `compliance.backup.destinationRegion ${region} is not in the EU: deploy only sends backups to the EU. Use a bucket in the EU and declare its region.`,
    );
  }
  return { storage: backup.storage.trim(), schedule, retentionDays: backup.retentionDays };
}

/** The one usable storage whose uuid or name is `reference`. Reads only. */
export async function resolveStorage(
  client: CoolifyClient,
  reference: string,
): Promise<CoolifyS3Storage> {
  const storages = await client.listS3Storages();
  const byUuid = storages.filter((storage) => storage.uuid === reference);
  const matches = byUuid.length > 0 ? byUuid : storages.filter((s) => s.name === reference);
  if (matches.length === 0) {
    throw new DeployPrerequisiteError(
      `No Coolify S3 storage is named or has the uuid "${reference}" (target.coolify.backup.storage). Create it in Coolify (Storages), then deploy again.`,
    );
  }
  const [storage] = matches;
  if (matches.length > 1 || storage === undefined) {
    throw new DeployPrerequisiteError(
      `${matches.length} Coolify S3 storages are named "${reference}". Set target.coolify.backup.storage to the uuid of the one to use: ${matches.map((s) => s.uuid).join(", ")}.`,
    );
  }
  if (!storage.isUsable) {
    throw new DeployPrerequisiteError(
      `Coolify S3 storage ${storage.name} (${storage.uuid}) is not usable. Check its endpoint and keys in Coolify (Storages, Validate), then deploy again.`,
    );
  }
  return storage;
}

/**
 * Create, update or keep the schedule that uploads to `storage`, and delete any second one to the
 * same storage. `enabled` is sent only on create: a schedule the user paused stays paused.
 */
export async function syncBackup(
  client: CoolifyClient,
  databaseUuid: string,
  spec: BackupSpec,
  storage: CoolifyS3Storage,
): Promise<BackupChange> {
  const ours = (await client.listDatabaseBackups(databaseUuid)).filter(
    (schedule) => schedule.saveS3 && schedule.storageUuids.includes(storage.uuid),
  );
  const [kept, ...duplicates] = ours;
  const deleted: string[] = [];
  for (const duplicate of duplicates) {
    await client.deleteDatabaseBackup(databaseUuid, duplicate.uuid);
    deleted.push(duplicate.uuid);
  }
  const base = { storage: storage.uuid, schedule: spec.schedule, deleted };
  if (kept === undefined) {
    const body: CoolifyBackupBody = {
      frequency: spec.schedule,
      save_s3: true,
      s3_storage_uuid: storage.uuid,
      disable_local_backup: true,
      dump_all: false,
      database_backup_retention_days_s3: spec.retentionDays,
      enabled: true,
    };
    const created = await client.createDatabaseBackup(databaseUuid, body);
    return { uuid: created.uuid, action: "created", ...base };
  }
  const changes: Partial<CoolifyBackupBody> = {};
  if (kept.frequency !== spec.schedule) {
    changes.frequency = spec.schedule;
  }
  if (kept.retentionDaysS3 !== spec.retentionDays) {
    changes.database_backup_retention_days_s3 = spec.retentionDays;
  }
  if (Object.keys(changes).length === 0) {
    return { uuid: kept.uuid, action: "unchanged", ...base };
  }
  await client.updateDatabaseBackup(databaseUuid, kept.uuid, changes);
  return { uuid: kept.uuid, action: "updated", ...base };
}

/** Epsylon's schedule and its newest run, for `status`; `null` without a backup block. */
export async function backupStatus(
  client: CoolifyClient,
  manifest: ManifestV1,
  databaseUuid: string,
): Promise<BackupStatus | null> {
  const reference = coolifyBlock(manifest).backup?.storage.trim();
  if (reference === undefined) {
    return null;
  }
  const storages = await client.listS3Storages();
  const storage =
    storages.find((item) => item.uuid === reference) ??
    storages.find((item) => item.name === reference);
  const schedule =
    storage === undefined
      ? undefined
      : (await client.listDatabaseBackups(databaseUuid)).find(
          (item) => item.saveS3 && item.storageUuids.includes(storage.uuid),
        );
  if (storage === undefined || schedule === undefined) {
    return {
      uuid: null,
      storage: storage?.uuid ?? reference,
      schedule: null,
      enabled: null,
      lastRun: null,
    };
  }
  const last = await client.lastBackupExecution(databaseUuid, schedule.uuid);
  return {
    uuid: schedule.uuid,
    storage: storage.uuid,
    schedule: schedule.frequency,
    enabled: schedule.enabled,
    lastRun:
      last === null
        ? null
        : {
            status: last.status,
            size: last.size,
            createdAt: last.createdAt,
            key: last.filename === null ? null : last.filename.replace(/^\/+/, ""),
          },
  };
}
