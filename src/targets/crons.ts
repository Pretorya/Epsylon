import type { ManifestV1 } from "../manifest/schema.js";
import { DeployPrerequisiteError } from "./errors.js";

/** Scheduled tasks whose name starts with this belong to Epsylon (ADR-0009). Others are never touched. */
export const CRON_TASK_PREFIX = "epsylon cron ";

/** Match by managed name once. Leftovers include removed crons and duplicates. */
export function planCrons<Spec extends { path: string }, Task extends { name: string }>(
  specs: readonly Spec[],
  tasks: readonly Task[],
  differs: (task: Task, spec: Spec) => boolean,
) {
  const stale = tasks.filter((task) => task.name.startsWith(CRON_TASK_PREFIX));
  const wanted = specs.map((spec) => {
    const index = stale.findIndex((task) => task.name === CRON_TASK_PREFIX + spec.path);
    const current = index < 0 ? undefined : stale.splice(index, 1)[0];
    const action = !current ? "create" : differs(current, spec) ? "update" : "unchanged";
    return { spec, current, action } as const;
  });
  return { wanted, stale };
}
/** The port of the generated image (`.epsylon/Dockerfile`). */
const APP_PORT = 3000;

/** One entry of `vercel.crons`, as a task to run in the app's container. */
export interface CronJob {
  path: string;
  /** Five fields, single spaces. */
  schedule: string;
  /** {@link CRON_TASK_PREFIX} and the path: how Epsylon finds its task again. */
  name: string;
  /** Reads `$CRON_SECRET` from the container, so the value is never in the task. */
  command: string;
}

/**
 * The jobs of `vercel.crons`, one per path. Throws `DEPLOY_PREREQUISITE` before any call on a
 * schedule that is not five fields or an unsafe path.
 */
export function cronJobs(manifest: ManifestV1): CronJob[] {
  const jobs = new Map<string, CronJob>();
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
    if (!jobs.has(cron.path)) {
      jobs.set(cron.path, {
        path: cron.path,
        schedule,
        name: `${CRON_TASK_PREFIX}${cron.path}`,
        command: `wget -q -O /dev/null --header="Authorization: Bearer $CRON_SECRET" 'http://127.0.0.1:${APP_PORT}${cron.path}'`,
      });
    }
  }
  return [...jobs.values()];
}
