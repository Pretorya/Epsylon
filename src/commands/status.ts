import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Command } from "commander";
import type { ProgramIO } from "../io.js";
import { MANIFEST_FILENAME, readManifestFile } from "../manifest/document.js";
import { ManifestValidationError } from "../manifest/errors.js";
import type { JsonObject } from "../output/json.js";
import { EXIT_ERROR, EXIT_SUCCESS, writeJsonEnvelope } from "../output/json.js";
import { CoolifyTarget } from "../targets/coolify/index.js";
import { DeployFailedError, DeployPrerequisiteError } from "../targets/errors.js";
import type { CronTaskStatus, DeploymentSummary } from "../targets/target.js";
import { MANIFEST_MISSING } from "./plan.js";
import { stepByName } from "./steps.js";

interface StatusOptions {
  json?: boolean;
  cwd?: string;
}

export interface StatusDependencies {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export function registerStatus(program: Command, io: ProgramIO): void {
  program
    .command(stepByName("status").name)
    .description(stepByName("status").description)
    .option("--json", "print machine-readable JSON output")
    .option("--cwd <path>", "read the manifest in another directory", process.cwd())
    .action(async (options: StatusOptions) => {
      process.exitCode = await runStatus(options, io);
    });
}

/**
 * Reads the application named by `target.coolify.applicationUuid` and its most recent
 * deployment. Changes nothing. Needs `COOLIFY_TOKEN` and the Coolify URL, like `deploy`.
 */
export async function runStatus(
  options: StatusOptions,
  io: ProgramIO,
  deps: StatusDependencies = {},
): Promise<number> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const manifestPath = join(cwd, MANIFEST_FILENAME);
  const json = options.json === true;
  const env = deps.env ?? process.env;

  if (!existsSync(manifestPath)) {
    const message = `${displayPath(manifestPath)} was not found. Run epsylon init first.`;
    return fail(io, json, MANIFEST_MISSING, message);
  }

  try {
    const manifest = readManifestFile(manifestPath);
    if (manifest.target.coolify.applicationUuid === null) {
      return fail(
        io,
        json,
        "DEPLOY_PREREQUISITE",
        "target.coolify.applicationUuid is not set. Run epsylon deploy first: it saves the application uuid.",
      );
    }
    const target = new CoolifyTarget(deps.fetch === undefined ? {} : { fetch: deps.fetch });
    const input = { cwd, manifest, env };
    const application = await target.status(input);
    const last = await target.lastDeployment(input, application.serviceUuid);
    const crons = await target.cronTasks(input, application.serviceUuid);

    if (json) {
      const data: JsonObject = {
        applicationUuid: application.serviceUuid,
        domains: [...application.domains],
        lastDeployment:
          last === null
            ? null
            : {
                deploymentUuid: last.deploymentUuid,
                status: last.status,
                createdAt: last.createdAt,
              },
        crons: crons.map((task) => ({ ...task })),
      };
      writeJsonEnvelope(io, { command: "status", status: "success", data });
    } else {
      io.writeOut(`Coolify application ${application.serviceUuid}.\n`);
      io.writeOut(
        `Domains: ${application.domains.length === 0 ? "none" : application.domains.join(", ")}\n`,
      );
      io.writeOut(`Last deployment: ${describe(last)}\n`);
      for (const task of crons) {
        io.writeOut(`Cron ${task.path} (${task.schedule}): ${describeCron(task)}\n`);
      }
    }
    return EXIT_SUCCESS;
  } catch (error) {
    if (error instanceof ManifestValidationError) {
      if (json) {
        writeJsonEnvelope(io, { command: "status", status: "error", errors: error.errors });
      } else {
        io.writeErr(`${error.errors.map((item) => item.message).join("\n")}\n`);
      }
      return EXIT_ERROR;
    }
    if (error instanceof DeployPrerequisiteError || error instanceof DeployFailedError) {
      return fail(io, json, error.code, error.message);
    }
    const message = error instanceof Error ? error.message : "status failed";
    return fail(io, json, "DEPLOY_FAILED", message);
  }
}

function describe(last: DeploymentSummary | null): string {
  if (last === null) {
    return "none";
  }
  const when = last.createdAt === null ? "" : `, ${last.createdAt}`;
  return `${last.deploymentUuid} (${last.status}${when})`;
}

function describeCron(task: CronTaskStatus): string {
  const state = task.enabled
    ? "enabled"
    : `disabled${task.disabledReason === null ? "" : ` (${task.disabledReason})`}`;
  const failures =
    task.consecutiveFailures > 0 ? `, ${task.consecutiveFailures} failed runs in a row` : "";
  return `${state}, last run ${task.lastRun ?? "never"}${failures}`;
}

function fail(io: ProgramIO, json: boolean, code: string, message: string): number {
  if (json) {
    writeJsonEnvelope(io, { command: "status", status: "error", errors: [{ code, message }] });
  } else {
    io.writeErr(`${message}\n`);
  }
  return EXIT_ERROR;
}

function displayPath(filePath: string): string {
  const fromCwd = relative(process.cwd(), filePath);
  if (fromCwd.startsWith("..") || isAbsolute(fromCwd)) {
    return filePath;
  }
  return fromCwd.split(sep).join("/");
}
