import { runPlan } from "../commands/plan.js";
import { withAutoWorkspace } from "./auto-workspace.js";
import { BuildError, Docker, type DockerRun, runDocker } from "./docker.js";
import { prepareBuild } from "./plan.js";

// Internal prototype. The caller owns cancellation and presents a single result.
export async function autoBuild(
  cwd: string,
  signal: AbortSignal,
  { run = runDocker, env = process.env }: { run?: DockerRun; env?: NodeJS.ProcessEnv } = {},
) {
  const docker = new Docker(run, signal, env);
  const workspace = await withAutoWorkspace(cwd, signal, async (copy) => {
    if (runPlan({ cwd: copy }, { writeOut: () => {}, writeErr: () => {} }) !== 0)
      throw new BuildError(
        "PLAN_INVALID",
        "Review the manifest and migration hooks before building.",
      );
    const plan = prepareBuild(copy, false, env);
    await docker.check();
    return docker.build(plan, "runner");
  });
  const errors = workspace.error ? [workspace.error] : [];
  if (workspace.integrity === "changed")
    errors.push(
      new BuildError(
        "SOURCE_CHANGED",
        "The source changed during the build. Review local edits and try again.",
      ),
    );
  const keep =
    !errors.length && !workspace.cleanupFailures.length && workspace.integrity === "unchanged";
  const cleanupFailures = [...workspace.cleanupFailures, ...(await docker.cleanup(keep))];
  if (cleanupFailures.length)
    errors.push(new BuildError("CLEANUP_FAILED", "Check remaining local build resources."));
  return {
    image: keep ? workspace.value : undefined,
    integrity: workspace.integrity,
    cleanupFailures,
    errors,
  };
}
