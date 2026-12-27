import type { ManifestV1 } from "../../manifest/schema.js";
import { CRON_TASK_PREFIX, cronJobs, planCrons } from "../crons.js";
import { DeployPrerequisiteError } from "../errors.js";
import type { CronSyncResult, CronTaskChange, CronTaskStatus } from "../target.js";
import type { CoolifyClient, CoolifyScheduledTask, CoolifyScheduledTaskBody } from "./client.js";

/** Coolify stores `command` and `name` in 255-character columns; longer is a bare `500`. */
const COOLIFY_TEXT_LIMIT = 255;
const CRON_TIMEOUT_SECONDS = 300;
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
  return cronJobs(manifest).map(({ path, schedule, name, command }) => {
    if (command.length > COOLIFY_TEXT_LIMIT || name.length > COOLIFY_TEXT_LIMIT) {
      throw new DeployPrerequisiteError(
        `Cron ${path}: the path is too long for a Coolify scheduled task (${COOLIFY_TEXT_LIMIT} characters with the command).`,
      );
    }
    return {
      path,
      schedule,
      task: {
        name,
        command,
        frequency: schedule,
        container: serviceName,
        timeout: CRON_TIMEOUT_SECONDS,
      },
    };
  });
}

export function cronPlan(specs: readonly CronTaskSpec[], tasks: readonly CoolifyScheduledTask[]) {
  return planCrons(
    specs,
    tasks,
    (task, spec) => Object.keys(differences(task, spec.task)).length > 0,
  );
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
  const { wanted, stale } = cronPlan(specs, await client.listScheduledTasks(applicationUuid));
  const changes: CronTaskChange[] = [];
  for (const { spec, current, action } of wanted) {
    if (current === undefined) {
      const created = await client.createScheduledTask(applicationUuid, spec.task);
      changes.push(change(spec.path, spec.schedule, created.uuid, "created"));
      continue;
    }
    if (action === "unchanged") {
      changes.push(change(spec.path, spec.schedule, current.uuid, "unchanged"));
      continue;
    }
    await client.updateScheduledTask(
      applicationUuid,
      current.uuid,
      differences(current, spec.task),
    );
    changes.push(change(spec.path, spec.schedule, current.uuid, "updated"));
  }

  for (const task of stale) {
    await client.deleteScheduledTask(applicationUuid, task.uuid);
    changes.push(
      change(task.name.slice(CRON_TASK_PREFIX.length), task.frequency, task.uuid, "deleted"),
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
