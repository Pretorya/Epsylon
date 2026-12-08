import type { ManifestV1 } from "../../manifest/schema.js";
import { DeployPrerequisiteError } from "../errors.js";
import type { CronSyncResult, CronTaskChange, CronTaskStatus } from "../target.js";
import type { CoolifyClient, CoolifyScheduledTask, CoolifyScheduledTaskBody } from "./client.js";

/** Tasks whose name starts with this belong to Epsylon (ADR-0009). Others are never touched. */
export const CRON_TASK_PREFIX = "epsylon cron ";
/** Coolify stores `command` and `name` in 255-character columns; longer is a bare `500`. */
const COOLIFY_TEXT_LIMIT = 255;
const CRON_TIMEOUT_SECONDS = 300;
/** The port of the generated image (`.epsylon/Dockerfile`). */
const APP_PORT = 3000;

export interface CronTaskSpec {
  path: string;
  schedule: string;
  task: CoolifyScheduledTaskBody;
}

/**
 * The tasks `deploy` keeps for `vercel.crons`. Throws `DEPLOY_PREREQUISITE` before any call on a
 * schedule that is not five fields, an unsafe path, or a task Coolify cannot store.
 */
export function cronTaskSpecs(manifest: ManifestV1, serviceName: string): CronTaskSpec[] {
  const specs: CronTaskSpec[] = [];
  const seen = new Set<string>();
  for (const cron of manifest.vercel.crons) {
    const schedule = cron.schedule.trim().split(/\s+/).join(" ");
    if (schedule.split(" ").length !== 5) {
      throw new DeployPrerequisiteError(
        `Cron ${cron.path}: the schedule "${cron.schedule}" is not five cron fields, as Vercel requires.`,
      );
    }
    if (!cron.path.startsWith("/") || /["'`\\\s\p{Cc}]/u.test(cron.path)) {
      throw new DeployPrerequisiteError(
        `Cron ${cron.path}: the path must start with / and have no quote, backslash, space or control character.`,
      );
    }
    if (seen.has(cron.path)) {
      continue;
    }
    seen.add(cron.path);
    const task: CoolifyScheduledTaskBody = {
      name: `${CRON_TASK_PREFIX}${cron.path}`,
      command: `wget -q -O /dev/null --header="Authorization: Bearer $CRON_SECRET" 'http://127.0.0.1:${APP_PORT}${cron.path}'`,
      frequency: schedule,
      container: serviceName,
      timeout: CRON_TIMEOUT_SECONDS,
    };
    if (task.command.length > COOLIFY_TEXT_LIMIT || task.name.length > COOLIFY_TEXT_LIMIT) {
      throw new DeployPrerequisiteError(
        `Cron ${cron.path}: the path is too long for a Coolify scheduled task (${COOLIFY_TEXT_LIMIT} characters with the command).`,
      );
    }
    specs.push({ path: cron.path, schedule, task });
  }
  return specs;
}

/**
 * Create, update and delete Epsylon's tasks so they match `specs`. `enabled` is never changed:
 * a task paused by the user or disabled by Coolify stays that way.
 */
export async function syncCronTasks(
  client: CoolifyClient,
  applicationUuid: string,
  specs: readonly CronTaskSpec[],
): Promise<CronTaskChange[]> {
  const existing = (await client.listScheduledTasks(applicationUuid)).filter((task) =>
    task.name.startsWith(CRON_TASK_PREFIX),
  );
  const byName = new Map<string, CoolifyScheduledTask>();
  const extras: CoolifyScheduledTask[] = [];
  for (const task of existing) {
    if (byName.has(task.name)) {
      extras.push(task);
    } else {
      byName.set(task.name, task);
    }
  }

  const changes: CronTaskChange[] = [];
  for (const spec of specs) {
    const current = byName.get(spec.task.name);
    byName.delete(spec.task.name);
    if (current === undefined) {
      const created = await client.createScheduledTask(applicationUuid, spec.task);
      changes.push(change(spec.path, spec.schedule, created.uuid, "created"));
      continue;
    }
    const patch = differences(current, spec.task);
    if (Object.keys(patch).length === 0) {
      changes.push(change(spec.path, spec.schedule, current.uuid, "unchanged"));
      continue;
    }
    await client.updateScheduledTask(applicationUuid, current.uuid, patch);
    changes.push(change(spec.path, spec.schedule, current.uuid, "updated"));
  }

  for (const stale of [...byName.values(), ...extras]) {
    await client.deleteScheduledTask(applicationUuid, stale.uuid);
    changes.push(
      change(stale.name.slice(CRON_TASK_PREFIX.length), stale.frequency, stale.uuid, "deleted"),
    );
  }
  return changes;
}

/** Warning for a server whose schedules do not run in UTC, as Vercel's do. */
export function timezoneWarnings(timezone: string | null): string[] {
  if (timezone === null || ["UTC", "Etc/UTC", "Etc/GMT", "GMT"].includes(timezone)) {
    return [];
  }
  return [
    `The Coolify server runs scheduled tasks in ${timezone}, not UTC as Vercel does. Each cron runs at that local time; adjust the schedules in vercel.json or set the server time zone to UTC in Coolify.`,
  ];
}

export async function cronTaskStatuses(
  client: CoolifyClient,
  applicationUuid: string,
): Promise<CronTaskStatus[]> {
  const tasks = (await client.listScheduledTasks(applicationUuid)).filter((task) =>
    task.name.startsWith(CRON_TASK_PREFIX),
  );
  const statuses: CronTaskStatus[] = [];
  for (const task of tasks) {
    statuses.push({
      path: task.name.slice(CRON_TASK_PREFIX.length),
      schedule: task.frequency,
      taskUuid: task.uuid,
      enabled: task.enabled,
      consecutiveFailures: task.consecutiveFailures,
      disabledReason: task.disabledReason,
      lastRun: await client.lastScheduledTaskRun(applicationUuid, task.uuid),
    });
  }
  return statuses;
}

export function emptyCronSync(): CronSyncResult {
  return { tasks: [], warnings: [] };
}

function differences(
  current: CoolifyScheduledTask,
  wanted: CoolifyScheduledTaskBody,
): Partial<CoolifyScheduledTaskBody> {
  const patch: Partial<CoolifyScheduledTaskBody> = {};
  if (current.frequency !== wanted.frequency) {
    patch.frequency = wanted.frequency;
  }
  // Coolify's task list hides `command`; compare it only when it is there. The path is in the
  // name, so a hidden command still matches the cron it was created for.
  if (current.command !== null && current.command !== wanted.command) {
    patch.command = wanted.command;
  }
  if (current.container !== wanted.container) {
    patch.container = wanted.container;
  }
  if (current.timeout !== wanted.timeout) {
    patch.timeout = wanted.timeout;
  }
  return patch;
}

function change(
  path: string,
  schedule: string,
  taskUuid: string,
  action: CronTaskChange["action"],
): CronTaskChange {
  return { path, schedule, taskUuid, action };
}
