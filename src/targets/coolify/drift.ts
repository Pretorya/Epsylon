import { KV_PASSWORD, usesKv } from "../../generators/docker.js";
import { coolifyBlock } from "../../manifest/host.js";
import type { ManifestV1 } from "../../manifest/schema.js";
import { blankToUndefined, domainAlreadyAttached, publicHttpsUrl } from "../inputs.js";
import { connectionVariableNames } from "../postgres.js";
import type { DriftItem, DriftReport } from "../target.js";
import { backupSpec } from "./backups.js";
import type { CoolifyApplication, CoolifyClient } from "./client.js";
import { CRON_TASK_PREFIX, cronTaskSpecs } from "./crons.js";
import { COOLIFY_DOMAIN } from "./inputs.js";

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

  items.push(...(await variableDrift(client, manifest, application.uuid)));

  const domain = blankToUndefined(env[COOLIFY_DOMAIN]);
  if (domain === undefined) {
    skipped.push(`domains: ${COOLIFY_DOMAIN} is not set, so there is no expected hostname`);
  } else {
    items.push(...domainDrift(publicHttpsUrl(domain, COOLIFY_DOMAIN), application.domains));
  }

  items.push(...(await cronDrift(client, manifest, application.uuid, serviceName)));
  items.push(...(await databaseDrift(client, manifest)));
  return { items, skipped };
}

/** Required manifest names, and the ones `deploy` sets, that the application does not have. */
async function variableDrift(
  client: CoolifyClient,
  manifest: ManifestV1,
  applicationUuid: string,
): Promise<DriftItem[]> {
  const expected = new Set(
    manifest.environment.variables
      .filter((variable) => variable.required && variable.name !== "COOLIFY_TOKEN")
      .map((variable) => variable.name),
  );
  const postgres = manifest.database.postgres.detected;
  if (postgres && (coolifyBlock(manifest).databaseUuid ?? null) !== null) {
    for (const name of connectionVariableNames(manifest)) {
      expected.add(name);
    }
  }
  if (usesKv(manifest)) {
    expected.add(KV_PASSWORD);
    // REDIS_URL and KV_URL come from the Compose file, not from Coolify's variables.
    expected.delete("REDIS_URL");
    expected.delete("KV_URL");
  }
  if (postgres && (coolifyBlock(manifest).databaseUuid ?? null) === null) {
    // Set by deploy once the database exists; reported under the database instead.
    for (const name of connectionVariableNames(manifest)) {
      expected.delete(name);
    }
  }
  const present = new Set((await client.listEnvs(applicationUuid)).map((entry) => entry.key));
  return [...expected]
    .filter((name) => !present.has(name))
    .sort()
    .map((name) => ({
      kind: "variable-missing",
      item: name,
      detail: `${name} is not set on the Coolify application.`,
    }));
}

function domainDrift(expected: string, domains: readonly string[]): DriftItem[] {
  const items: DriftItem[] = [];
  if (!domainAlreadyAttached(domains, expected)) {
    items.push({
      kind: "domain-missing",
      item: new URL(expected).host,
      detail: `${COOLIFY_DOMAIN} ${new URL(expected).host} is not attached to the application.`,
    });
  }
  for (const domain of domains) {
    if (!domainAlreadyAttached([expected], domain)) {
      items.push({
        kind: "domain-extra",
        item: domain,
        detail: `${domain} is attached in Coolify but is not ${COOLIFY_DOMAIN}.`,
      });
    }
  }
  return items;
}

async function cronDrift(
  client: CoolifyClient,
  manifest: ManifestV1,
  applicationUuid: string,
  serviceName: string,
): Promise<DriftItem[]> {
  const specs = cronTaskSpecs(manifest, serviceName);
  const tasks = (await client.listScheduledTasks(applicationUuid)).filter((task) =>
    task.name.startsWith(CRON_TASK_PREFIX),
  );
  const items: DriftItem[] = [];
  const wanted = new Set<string>();
  for (const spec of specs) {
    wanted.add(spec.task.name);
    const task = tasks.find((candidate) => candidate.name === spec.task.name);
    if (task === undefined) {
      items.push({
        kind: "cron-missing",
        item: spec.path,
        detail: `No scheduled task for cron ${spec.path}.`,
      });
      continue;
    }
    const changes: string[] = [];
    if (task.frequency !== spec.task.frequency) {
      changes.push(`schedule ${task.frequency}, not ${spec.task.frequency}`);
    }
    if (task.container !== spec.task.container) {
      changes.push(`container ${task.container || "(none)"}, not ${spec.task.container}`);
    }
    if (changes.length > 0) {
      items.push({
        kind: "cron-changed",
        item: spec.path,
        detail: `Scheduled task for cron ${spec.path}: ${changes.join("; ")}.`,
      });
    }
    if (!task.enabled) {
      items.push({
        kind: "cron-disabled",
        item: spec.path,
        detail: `Scheduled task for cron ${spec.path} is disabled${task.disabledReason === null ? "" : ` (${task.disabledReason})`}.`,
      });
    }
  }
  for (const task of tasks) {
    if (!wanted.has(task.name)) {
      const path = task.name.slice(CRON_TASK_PREFIX.length);
      items.push({
        kind: "cron-extra",
        item: path,
        detail: `Scheduled task ${task.name} has no cron in vercel.crons.`,
      });
    }
  }
  return items;
}

async function databaseDrift(client: CoolifyClient, manifest: ManifestV1): Promise<DriftItem[]> {
  if (!manifest.database.postgres.detected) {
    return [];
  }
  const uuid = coolifyBlock(manifest).databaseUuid ?? null;
  if (uuid === null) {
    return [
      {
        kind: "database-missing",
        item: "target.coolify.databaseUuid",
        detail: "Postgres was detected but no Coolify database is saved. Run epsylon deploy.",
      },
    ];
  }
  const database = await client.findDatabase(uuid);
  if (database === null) {
    return [
      {
        kind: "database-missing",
        item: uuid,
        detail: `Coolify database ${uuid} (target.coolify.databaseUuid) was not found.`,
      },
    ];
  }
  const items: DriftItem[] = [];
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
    const detail = error instanceof Error ? error.message : "invalid block";
    return [{ kind: "backup-invalid", item: "target.coolify.backup", detail }];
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
  const items: DriftItem[] = [];
  const changes: string[] = [];
  if (schedule.frequency !== spec.schedule) {
    changes.push(`schedule ${schedule.frequency}, not ${spec.schedule}`);
  }
  if (schedule.retentionDaysS3 !== spec.retentionDays) {
    changes.push(
      `S3 retention ${schedule.retentionDaysS3 ?? "unset"} days, not ${spec.retentionDays}`,
    );
  }
  if (changes.length > 0) {
    items.push({
      kind: "backup-changed",
      item: schedule.uuid,
      detail: `Backup schedule ${schedule.uuid}: ${changes.join("; ")}.`,
    });
  }
  if (!schedule.enabled) {
    items.push({
      kind: "backup-disabled",
      item: schedule.uuid,
      detail: `Backup schedule ${schedule.uuid} is disabled.`,
    });
  }
  return items;
}
