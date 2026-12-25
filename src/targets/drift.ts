import { KV_PASSWORD, usesKv } from "../generators/docker.js";
import { applicationVariables } from "../manifest/environment.js";
import { manifestHost } from "../manifest/host.js";
import type { ManifestV1 } from "../manifest/schema.js";
import { CRON_TASK_PREFIX } from "./crons.js";
import { domainAlreadyAttached, type HostNames } from "./inputs.js";
import { connectionVariableNames } from "./postgres.js";
import type { DriftItem } from "./target.js";

/**
 * `status --drift` (#143): comparisons that do not depend on the host. Each host reads its own
 * state and passes it here. Variable values never reach a report: names only.
 */

/** Required manifest names, and the ones `deploy` sets, that the application does not have. */
export function variableDrift(manifest: ManifestV1, present: ReadonlySet<string>): DriftItem[] {
  const host = manifestHost(manifest);
  const expected = new Set(
    applicationVariables(manifest)
      .filter(({ required, build }) => required || build)
      .map(({ name }) => name),
  );
  if (usesKv(manifest)) {
    expected.add(KV_PASSWORD);
    // REDIS_URL and KV_URL come from the Compose file, not from the host's variables.
    expected.delete("REDIS_URL");
    expected.delete("KV_URL");
  }
  if (manifest.database.postgres.detected) {
    for (const name of connectionVariableNames(manifest)) {
      if (host.databaseId === null) {
        // Set by deploy once the database exists; reported under the database instead.
        expected.delete(name);
      } else {
        expected.add(name);
      }
    }
  }
  return [...expected]
    .filter((name) => !present.has(name))
    .sort()
    .map((name) => ({
      kind: "variable-missing",
      item: name,
      detail: `${name} is not set on the ${host.label} application.`,
    }));
}

export function domainDrift(
  expected: string,
  domains: readonly string[],
  names: HostNames,
): DriftItem[] {
  const items: DriftItem[] = [];
  if (!domainAlreadyAttached(domains, expected)) {
    items.push({
      kind: "domain-missing",
      item: new URL(expected).host,
      detail: `${names.domainEnv} ${new URL(expected).host} is not attached to the application.`,
    });
  }
  for (const domain of domains) {
    if (!domainAlreadyAttached([expected], domain)) {
      items.push({
        kind: "domain-extra",
        item: domain,
        detail: `${domain} is attached in ${names.label} but is not ${names.domainEnv}.`,
      });
    }
  }
  return items;
}

/**
 * `wanted` are the tasks `deploy` would keep, `tasks` the ones on the host: Epsylon's are compared,
 * the others ignored. `differences` describes what a task has instead of what is wanted.
 */
export function cronDrift<
  Wanted extends { path: string; name: string },
  Task extends { name: string; enabled: boolean; disabledReason: string | null },
>(
  wanted: readonly Wanted[],
  tasks: readonly Task[],
  differences: (task: Task, wanted: Wanted) => string[],
): DriftItem[] {
  const own = tasks.filter(({ name }) => name.startsWith(CRON_TASK_PREFIX));
  const items: DriftItem[] = [];
  for (const job of wanted) {
    const task = own.find(({ name }) => name === job.name);
    if (task === undefined) {
      items.push({
        kind: "cron-missing",
        item: job.path,
        detail: `No scheduled task for cron ${job.path}.`,
      });
      continue;
    }
    const changes = differences(task, job);
    if (changes.length > 0) {
      items.push({
        kind: "cron-changed",
        item: job.path,
        detail: `Scheduled task for cron ${job.path}: ${changes.join("; ")}.`,
      });
    }
    if (!task.enabled) {
      items.push({
        kind: "cron-disabled",
        item: job.path,
        detail: `Scheduled task for cron ${job.path} is disabled${task.disabledReason === null ? "" : ` (${task.disabledReason})`}.`,
      });
    }
  }
  const names = new Set(wanted.map(({ name }) => name));
  for (const { name } of own) {
    if (!names.has(name)) {
      items.push({
        kind: "cron-extra",
        item: name.slice(CRON_TASK_PREFIX.length),
        detail: `Scheduled task ${name} has no cron in vercel.crons.`,
      });
    }
  }
  return items;
}

/** The saved database is gone, or `deploy` never created it. */
export function missingDatabase(manifest: ManifestV1): DriftItem {
  const { label, databaseId, fields } = manifestHost(manifest);
  return databaseId === null
    ? {
        kind: "database-missing",
        item: fields.database,
        detail: `Postgres was detected but no ${label} database is saved. Run epsylon deploy.`,
      }
    : {
        kind: "database-missing",
        item: databaseId,
        detail: `${label} database ${databaseId} (${fields.database}) was not found.`,
      };
}

/** A `backup` block that `deploy` would refuse. */
export function invalidBackup(manifest: ManifestV1, error: unknown): DriftItem {
  return {
    kind: "backup-invalid",
    item: manifestHost(manifest).fields.backup,
    detail: error instanceof Error ? error.message : "invalid block",
  };
}

/** Epsylon's backup schedule: what differs, and whether it is paused. */
export function backupScheduleDrift(
  id: string,
  enabled: boolean,
  changes: readonly string[],
): DriftItem[] {
  const items: DriftItem[] = [];
  if (changes.length > 0) {
    items.push({
      kind: "backup-changed",
      item: id,
      detail: `Backup schedule ${id}: ${changes.join("; ")}.`,
    });
  }
  if (!enabled) {
    items.push({
      kind: "backup-disabled",
      item: id,
      detail: `Backup schedule ${id} is disabled.`,
    });
  }
  return items;
}
