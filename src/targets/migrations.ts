import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildScriptWarning } from "../detectors/migrations.js";
import {
  buildSecretNames,
  generateDockerFiles,
  LOCAL_COMPOSE_RELATIVE_PATH,
} from "../generators/docker.js";
import type { ManifestV1 } from "../manifest/schema.js";
import { realClock } from "./clock.js";
import { DeployFailedError, DeployPrerequisiteError } from "./errors.js";
import type { Target, TargetDeployInput } from "./target.js";

export function checkMigrationPlan(cwd: string, manifest: ManifestV1): void {
  const warning = buildScriptWarning(cwd);
  if (warning) throw new DeployPrerequisiteError(warning);
  if (!manifest.database.migrations && !buildSecretNames(manifest).length) return;
  for (const file of generateDockerFiles(manifest)) {
    if (file.relativePath === LOCAL_COMPOSE_RELATIVE_PATH) continue;
    const path = join(cwd, file.relativePath);
    if (
      !existsSync(path) ||
      readFileSync(path, "utf8").replaceAll("\r\n", "\n") !== file.contents
    ) {
      throw new DeployPrerequisiteError(
        file.relativePath +
          " is missing or stale. Run epsylon plan and commit the generated files before deploying.",
      );
    }
  }
}

/** A successful web probe can come from the old version. Only accept this job's own result. */
export async function runMigrations(
  input: TargetDeployInput,
  target: Target,
  start: () => Promise<string | null>,
): Promise<void> {
  const clock = input.migration?.clock ?? realClock;
  const deadline = input.migration?.deadline ?? clock.now() + 900_000;
  let outcome = "failed";
  try {
    const id = await start();
    if (id !== null) {
      while (clock.now() < deadline) {
        const status = await target.deploymentStatus(input, id);
        if (status === "finished") return;
        if (status !== "queued" && status !== "in_progress") break;
        await clock.sleep(Math.min(5000, deadline - clock.now()));
      }
      if (clock.now() >= deadline) outcome = "timed out and may still be running";
    }
  } catch (error) {
    // Host error bodies and migration diagnostics may include the full connection string.
    if (error instanceof MigrationSetupError) throw error;
  }
  throw new DeployFailedError(
    "Database migration " +
      outcome +
      ". Web deployment was not started. Check the migrations application on the host before retrying.",
  );
}

export class MigrationSetupError extends DeployPrerequisiteError {}
