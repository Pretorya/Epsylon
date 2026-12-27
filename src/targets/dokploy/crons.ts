import type { ManifestV1 } from "../../manifest/schema.js";
import { CRON_TASK_PREFIX, cronJobs, planCrons } from "../crons.js";
import { DeployPrerequisiteError } from "../errors.js";
import type { CronTaskChange, CronTaskStatus } from "../target.js";
import { type DokployClient, type DokploySchedule, runStatus } from "./client.js";
import { isCronExpression } from "./inputs.js";

/**
 * `vercel.crons` as Dokploy schedules on the application (ADR-0009, ADR-0012). A schedule belongs
 * to Epsylon when its name starts with {@link CRON_TASK_PREFIX}; the others are never touched.
 */

/** What Epsylon decides about a schedule. `enabled` is not here: a pause is the user's. */
export type ScheduleSpec = Pick<
  DokploySchedule,
  "name" | "cronExpression" | "command" | "serviceName" | "shellType" | "timezone"
> & { path: string };

/** Vercel runs crons in UTC. */
const TIMEZONE = "UTC";

/** The schedules `deploy` keeps. Throws `DEPLOY_PREREQUISITE` before any call. */
export function scheduleSpecs(manifest: ManifestV1, serviceName: string): ScheduleSpec[] {
  return cronJobs(manifest).map(({ path, schedule, name, command }) => {
    if (!isCronExpression(schedule)) {
      throw new DeployPrerequisiteError(
        `Cron ${path}: the schedule "${schedule}" is not a cron expression.`,
      );
    }
    return {
      path,
      name,
      cronExpression: schedule,
      command,
      serviceName,
      // The generated image has no bash, which is Dokploy's default.
      shellType: "sh",
      timezone: TIMEZONE,
    };
  });
}

export function cronPlan(specs: readonly ScheduleSpec[], tasks: readonly DokploySchedule[]) {
  return planCrons(specs, tasks, (task, spec) => scheduleDifferences(task, spec).length > 0);
}

/** Create, update and delete Epsylon's schedules so they match `specs`. */
export async function syncSchedules(
  client: DokployClient,
  composeId: string,
  specs: readonly ScheduleSpec[],
): Promise<CronTaskChange[]> {
  const { wanted, stale } = cronPlan(specs, await client.listSchedules(composeId));
  const changes: CronTaskChange[] = [];
  for (const {
    spec: { path, ...spec },
    current,
    action,
  } of wanted) {
    const base = { path, schedule: spec.cronExpression };
    if (current === undefined) {
      const id = await client.createSchedule(composeId, spec);
      changes.push({ ...base, taskUuid: id, action: "created" });
    } else if (action === "unchanged") {
      changes.push({ ...base, taskUuid: current.id, action: "unchanged" });
    } else {
      await client.updateSchedule(composeId, current.id, { ...spec, enabled: current.enabled });
      changes.push({ ...base, taskUuid: current.id, action: "updated" });
    }
  }
  // Crons that are gone, and second schedules with the same name.
  for (const schedule of stale) {
    await client.deleteSchedule(schedule.id);
    changes.push({
      path: schedule.name.slice(CRON_TASK_PREFIX.length),
      schedule: schedule.cronExpression,
      taskUuid: schedule.id,
      action: "deleted",
    });
  }
  return changes;
}

/** What `current` has instead of what Epsylon wants, in words. */
export function scheduleDifferences(
  current: DokploySchedule,
  wanted: Omit<ScheduleSpec, "path">,
): string[] {
  const differences: string[] = [];
  if (current.cronExpression !== wanted.cronExpression) {
    differences.push(`schedule ${current.cronExpression}, not ${wanted.cronExpression}`);
  }
  if (current.serviceName !== wanted.serviceName) {
    differences.push(`service ${current.serviceName ?? "(none)"}, not ${wanted.serviceName}`);
  }
  // Dokploy runs a schedule without a time zone in UTC.
  if ((current.timezone ?? TIMEZONE) !== wanted.timezone) {
    differences.push(`time zone ${current.timezone}, not ${wanted.timezone}`);
  }
  if (current.command !== wanted.command || current.shellType !== wanted.shellType) {
    differences.push("another command");
  }
  return differences;
}

export async function scheduleStatuses(
  client: DokployClient,
  composeId: string,
): Promise<CronTaskStatus[]> {
  return ownSchedules(await client.listSchedules(composeId)).map((schedule) => {
    const [last] = schedule.runs;
    const firstSuccess = schedule.runs.findIndex(({ status }) => status !== "error");
    return {
      path: schedule.name.slice(CRON_TASK_PREFIX.length),
      schedule: schedule.cronExpression,
      taskUuid: schedule.id,
      enabled: schedule.enabled,
      // Dokploy has no counter: this counts the runs it keeps, ten at most.
      consecutiveFailures: firstSuccess === -1 ? schedule.runs.length : firstSuccess,
      disabledReason: null,
      lastRun: last === undefined ? null : runStatus(last.status),
    };
  });
}

function ownSchedules(schedules: readonly DokploySchedule[]): DokploySchedule[] {
  return schedules.filter(({ name }) => name.startsWith(CRON_TASK_PREFIX));
}
