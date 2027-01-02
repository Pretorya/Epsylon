import { runPlan } from "../commands/plan.js";
import { autoStandalone } from "./auto-standalone.js";
import { withAutoWorkspace } from "./auto-workspace.js";
import { BuildError, Docker, type DockerRun, runDocker } from "./docker.js";
import { prepareBuild } from "./plan.js";

export function autoReport() {
  return {
    enabled: true,
    config: null as ReturnType<typeof autoStandalone> | null,
    edits: [] as { file: string; summary: string }[],
    planDirectory: null as string | null,
    integrity: "unchecked" as "unchecked" | "changed" | "unchanged",
    cleanup: "not-started" as "not-started" | "complete" | "incomplete",
    nextStep: "Review the reported problem before retrying epsylon build --auto.",
  };
}

// Keep the normal plan guards, but never forward a nested envelope, absolute
// temporary paths, or raw parser diagnostics to the operator.
function planCopy(copy: string) {
  let output = "";
  if (
    runPlan(
      { cwd: copy, json: true },
      {
        writeOut: (text) => {
          output += text;
        },
        writeErr: () => {},
      },
    ) === 0
  )
    return;
  const report = JSON.parse(output);
  if (report.data?.migrationRisks?.length)
    throw new BuildError(
      "PLAN_INVALID",
      "Review the install and build migration hooks with epsylon fix --migrations. Automatic builds never change migration jobs.",
    );
  throw new BuildError(
    "PLAN_INVALID",
    "Check epsylon.yaml and required workspace files. Run epsylon init or review epsylon plan.",
  );
}

// The caller owns cancellation and presents a single result.
export async function autoBuild(
  cwd: string,
  signal: AbortSignal,
  {
    run = runDocker,
    env = process.env,
    envFile,
  }: { run?: DockerRun; env?: NodeJS.ProcessEnv; envFile?: string | undefined } = {},
) {
  const docker = new Docker(run, signal, env);
  const auto = autoReport();
  let stage: "plan" | "docker" | "build" = "plan";
  const workspace = await withAutoWorkspace(
    cwd,
    signal,
    async (copy) => {
      planCopy(copy);
      auto.planDirectory = ".epsylon/";
      auto.config = autoStandalone(copy);
      if (auto.config.action !== "unchanged")
        auto.edits.push({
          file: auto.config.file,
          summary: 'Enable output: "standalone" in the temporary copy.',
        });
      const plan = prepareBuild(copy, false, env, envFile);
      try {
        stage = "docker";
        await docker.check();
        stage = "build";
        return await docker.build(plan, "runner");
      } catch (error) {
        if (error instanceof BuildError) throw error;
        throw new BuildError("DOCKER_UNAVAILABLE", "Check the local Docker CLI and daemon.");
      }
    },
    envFile,
  );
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
  auto.integrity = workspace.integrity;
  auto.cleanup = cleanupFailures.length ? "incomplete" : "complete";
  auto.nextStep = cleanupFailures.length
    ? "Inspect the listed temporary resources before retrying."
    : (errors[0]?.message ??
      (auto.edits.length
        ? "Review epsylon fix before making the temporary edit permanent. Run epsylon plan before deployment."
        : "Standalone output is already enabled. Run epsylon plan before deployment."));
  return {
    stage,
    auto,
    image: keep ? workspace.value : undefined,
    integrity: workspace.integrity,
    cleanupFailures,
    errors,
  };
}
