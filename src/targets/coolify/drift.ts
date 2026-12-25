import { coolifyBlock } from "../../manifest/host.js";
import type { ManifestV1 } from "../../manifest/schema.js";
import {
  backupScheduleDrift,
  cronDrift,
  domainDrift,
  invalidBackup,
  missingDatabase,
  variableDrift,
} from "../drift.js";
import { blankToUndefined, publicHttpsUrl } from "../inputs.js";
import { postgresVersionDrift } from "../postgres.js";
import type { DriftItem, DriftReport } from "../target.js";
import { backupSpec } from "./backups.js";
import type { CoolifyApplication, CoolifyClient } from "./client.js";
import { cronTaskSpecs } from "./crons.js";
import { COOLIFY_DOMAIN, COOLIFY_NAMES } from "./inputs.js";

/**
 * `status --drift` (#143): what the Coolify application no longer has, or has differently, compared
 * with `epsylon.yaml`. Reads only. Variable values are never read into the report: names only.
 */
export async function computeDrift(
  client: CoolifyClient,
  manifest: ManifestV1,
  env: NodeJS.ProcessEnv,
  application: CoolifyApplication,
  serviceName: string,
): Promise<DriftReport> {
  const items: DriftItem[] = [];
  const skipped: string[] = [];

  const variables = await client.listEnvs(application.uuid);
  const present = new Set(variables.filter(({ value }) => value !== "").map(({ key }) => key));
  // Only trust the deployed mapping, never the local plan that might not have shipped yet.
  if (manifest.database.postgres.detected && serviceName === "app" && present.has("DATABASE_URL")) {
    for (const name of application.databaseAliases ?? []) present.add(name);
  }
  items.push(...variableDrift(manifest, present));

  const domain = blankToUndefined(env[COOLIFY_DOMAIN]);
  if (domain === undefined) {
    skipped.push(`domains: ${COOLIFY_DOMAIN} is not set, so there is no expected hostname`);
  } else {
    items.push(
      ...domainDrift(publicHttpsUrl(domain, COOLIFY_DOMAIN), application.domains, COOLIFY_NAMES),
    );
  }

  const wanted = cronTaskSpecs(manifest, serviceName).map(({ path, task }) => ({ path, ...task }));
  const tasks = await client.listScheduledTasks(application.uuid);
  items.push(
    ...cronDrift(wanted, tasks, (task, job) => [
      ...(task.frequency === job.frequency
        ? []
        : [`schedule ${task.frequency}, not ${job.frequency}`]),
      ...(task.container === job.container
        ? []
        : [`container ${task.container || "(none)"}, not ${job.container}`]),
    ]),
  );
  items.push(...(await databaseDrift(client, manifest)));
  return { items, skipped };
}

async function databaseDrift(client: CoolifyClient, manifest: ManifestV1): Promise<DriftItem[]> {
  if (!manifest.database.postgres.detected) {
    return [];
  }
  const uuid = coolifyBlock(manifest).databaseUuid ?? null;
  const database = uuid === null ? null : await client.findDatabase(uuid);
  if (uuid === null || database === null) {
    return [missingDatabase(manifest)];
  }
  const items = postgresVersionDrift(manifest, uuid, database.major);
  if (database.isPublic) {
    items.push({
      kind: "database-public",
      item: uuid,
      detail: `Coolify database ${uuid} is public.`,
    });
  }
  items.push(...(await backupDrift(client, manifest, uuid)));
  return items;
}

async function backupDrift(
  client: CoolifyClient,
  manifest: ManifestV1,
  databaseUuid: string,
): Promise<DriftItem[]> {
  let spec: ReturnType<typeof backupSpec>;
  try {
    spec = backupSpec(manifest);
  } catch (error) {
    return [invalidBackup(manifest, error)];
  }
  if (spec === null) {
    return [];
  }
  const storages = await client.listS3Storages();
  const storage =
    storages.find((item) => item.uuid === spec.storage) ??
    storages.find((item) => item.name === spec.storage);
  if (storage === undefined) {
    return [
      {
        kind: "backup-missing",
        item: spec.storage,
        detail: `No Coolify S3 storage is named or has the uuid ${spec.storage}.`,
      },
    ];
  }
  const schedule = (await client.listDatabaseBackups(databaseUuid)).find(
    (item) => item.saveS3 && item.storageUuids.includes(storage.uuid),
  );
  if (schedule === undefined) {
    return [
      {
        kind: "backup-missing",
        item: spec.storage,
        detail: `No backup schedule of database ${databaseUuid} uploads to ${spec.storage}.`,
      },
    ];
  }
  const changes: string[] = [];
  if (schedule.frequency !== spec.schedule) {
    changes.push(`schedule ${schedule.frequency}, not ${spec.schedule}`);
  }
  if (schedule.retentionDaysS3 !== spec.retentionDays) {
    changes.push(
      `S3 retention ${schedule.retentionDaysS3 ?? "unset"} days, not ${spec.retentionDays}`,
    );
  }
  return backupScheduleDrift(schedule.uuid, schedule.enabled, changes);
}
