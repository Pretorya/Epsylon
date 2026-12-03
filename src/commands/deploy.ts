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
import type { TargetDeployResult } from "../targets/target.js";
import { MANIFEST_MISSING } from "./plan.js";
import { stepByName } from "./steps.js";

interface DeployOptions {
  json?: boolean;
  cwd?: string;
}

export interface DeployDependencies {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export function registerDeploy(program: Command, io: ProgramIO): void {
  program
    .command(stepByName("deploy").name)
    .description(stepByName("deploy").description)
    .option("--json", "print machine-readable JSON output")
    .option("--cwd <path>", "read the manifest in another directory", process.cwd())
    .action(async (options: DeployOptions) => {
      process.exitCode = await runDeploy(options, io);
    });
}

/**
 * Create or update the Coolify Compose service described by `epsylon.yaml` and `.epsylon/`.
 * The service uuid is printed for the user to save. This command does not write the manifest.
 */
export async function runDeploy(
  options: DeployOptions,
  io: ProgramIO,
  deps: DeployDependencies = {},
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
    const target = new CoolifyTarget(deps.fetch === undefined ? {} : { fetch: deps.fetch });
    const result = await target.deploy({ cwd, manifest, env });
    if (json) {
      const data: JsonObject = {
        serviceUuid: result.serviceUuid,
        created: result.created,
        url: result.url,
        domains: [...result.domains],
      };
      writeJsonEnvelope(io, { command: "deploy", status: "success", data });
    } else {
      writeHuman(io, result);
    }
    return EXIT_SUCCESS;
  } catch (error) {
    if (error instanceof ManifestValidationError) {
      if (json) {
        writeJsonEnvelope(io, { command: "deploy", status: "error", errors: error.errors });
      } else {
        io.writeErr(`${error.errors.map((item) => item.message).join("\n")}\n`);
      }
      return EXIT_ERROR;
    }
    if (error instanceof DeployPrerequisiteError || error instanceof DeployFailedError) {
      return fail(io, json, error.code, error.message);
    }
    const message = error instanceof Error ? error.message : "deploy failed";
    return fail(io, json, "DEPLOY_FAILED", message);
  }
}

function writeHuman(io: ProgramIO, result: TargetDeployResult): void {
  const verb = result.created ? "Created" : "Updated";
  io.writeOut(`${verb} Coolify service ${result.serviceUuid}.\n`);
  if (result.url !== null) {
    io.writeOut(`Public URL: ${result.url}\n`);
  }
  if (result.created) {
    io.writeOut(
      `Set target.coolify.applicationUuid to ${result.serviceUuid} in epsylon.yaml before the next deploy.\n`,
    );
  }
}

function fail(io: ProgramIO, json: boolean, code: string, message: string): number {
  if (json) {
    writeJsonEnvelope(io, {
      command: "deploy",
      status: "error",
      errors: [{ code, message }],
    });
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
