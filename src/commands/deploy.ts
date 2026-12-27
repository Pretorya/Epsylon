import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Command } from "commander";
import { type EnvFileValues, mergeEnv, readEnvFile } from "../env-file.js";
import type { ProgramIO } from "../io.js";
import {
  MANIFEST_FILENAME,
  readManifestFile,
  writeApplicationUuid,
  writeDatabaseUuid,
  writeMigrationId,
} from "../manifest/document.js";
import { ManifestValidationError } from "../manifest/errors.js";
import { type ManifestHost, manifestHost } from "../manifest/host.js";
import type { JsonObject } from "../output/json.js";
import { EXIT_ERROR, EXIT_SUCCESS, writeJsonEnvelope } from "../output/json.js";
import { type Clock, realClock } from "../targets/clock.js";
import { createTarget } from "../targets/create.js";
import { DeployFailedError, DeployPrerequisiteError } from "../targets/errors.js";
import { checkMigrationPlan } from "../targets/migrations.js";
import type { TargetDeployResult } from "../targets/target.js";
import { DEFAULT_WAIT_TIMEOUT_SECONDS, type WaitResult, waitForDeployment } from "./deploy-wait.js";
import { MANIFEST_MISSING } from "./plan.js";
import { stepByName } from "./steps.js";

interface DeployOptions {
  dryRun?: boolean;
  json?: boolean;
  cwd?: string;
  wait?: boolean;
  /** Seconds, as typed on the command line. */
  timeout?: string;
  takeOverDomain?: boolean;
  /** Dotenv file with values for the manifest's variables, as typed on the command line. */
  envFile?: string;
  /** Create the standalone Postgres for an application deployed before 0.4 (ADR-0011). */
  createDatabase?: boolean;
}

export interface DeployDependencies {
  createTarget?: typeof createTarget;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** Time source and sleep for `--wait`; tests pass a fake one. */
  clock?: Clock;
}

export function registerDeploy(program: Command, io: ProgramIO): void {
  program
    .command(stepByName("deploy").name)
    .description(stepByName("deploy").description)
    .option("--json", "print machine-readable JSON output")
    .option("--cwd <path>", "read the manifest in another directory", process.cwd())
    .option("--dry-run", "preview deployment changes using authenticated reads only")
    .option("--wait", "wait for the deployment to finish and the public URL to answer")
    .option(
      "--take-over-domain",
      "attach the hostname even if another resource of the host uses it",
    )
    .option(
      "--env-file <path>",
      "read variable values from a dotenv file (a value set in the environment wins)",
    )
    .option(
      "--create-database",
      "Coolify: create the Postgres for an application whose data is still in its Compose volume (see MIGRATION.md)",
    )
    .option(
      "--timeout <seconds>",
      `how long --wait waits in total (default ${DEFAULT_WAIT_TIMEOUT_SECONDS})`,
    )
    .action(async (options: DeployOptions) => {
      process.exitCode = await runDeploy(options, io);
    });
}

/**
 * Create or update the Compose application described by `epsylon.yaml` and `.epsylon/`.
 * A create saves the application's id in the manifest and leaves the rest of the file as it was.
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
  if (options.dryRun && (options.wait || options.timeout !== undefined))
    return fail(
      io,
      json,
      "DEPLOY_PREREQUISITE",
      "--dry-run cannot be combined with --wait or --timeout.",
    );
  const timeoutSeconds = parseTimeout(options.timeout);
  if (timeoutSeconds === undefined) {
    return fail(
      io,
      json,
      "DEPLOY_PREREQUISITE",
      "--timeout must be a whole number of seconds above 0.",
    );
  }

  let host: ManifestHost | undefined;
  const saved = new Set<"application" | "database">();
  try {
    const manifest = readManifestFile(manifestPath);
    host = manifestHost(manifest);
    checkMigrationPlan(cwd, manifest);
    const clock = deps.clock ?? realClock;
    const deadline = clock.now() + timeoutSeconds * 1000;
    let envFile: EnvFileValues | undefined;
    if (options.envFile !== undefined) {
      envFile = readEnvFile(resolve(options.envFile), options.envFile, manifest);
      writeEnvFileNotes(io, options.envFile, envFile, host);
    }
    const target = (deps.createTarget ?? createTarget)(manifest, {
      fetch: deps.fetch,
      clock: deps.clock,
    });
    const prepared = {
      cwd,
      manifest,
      env: mergeEnv(env, envFile?.values ?? {}),
      takeOverDomain: options.takeOverDomain === true,
      createDatabase: options.createDatabase === true,
    };
    for (const warning of target.warnings(prepared)) {
      io.writeErr(`Warning: ${warning}\n`);
    }
    if (options.dryRun) {
      const preview = await target.preview(prepared);
      if (json) {
        writeJsonEnvelope(io, {
          command: "deploy",
          status: "success",
          data: { host: host.id, dryRun: true, ...preview },
        });
      } else {
        io.writeOut(
          `Dry run — ${host.label}, server ${preview.serverId ?? "local"}, environment ${preview.environment}\n`,
        );
        for (const { action, resource, detail, variables } of preview.changes) {
          io.writeOut(
            `  ${action} ${resource}: ${detail}${variables?.length ? ` [${variables.join(", ")}]` : ""}\n`,
          );
        }
        for (const warning of preview.warnings) io.writeErr(`Warning: ${warning}\n`);
        io.writeOut("No changes made.\n");
      }
      return EXIT_SUCCESS;
    }
    const selectedHost = host;
    function saveResourceId(kind: "application" | "database", id: string) {
      if (saved.has(kind)) return;
      if (kind === "application") saveCreatedUuid(manifestPath, id, selectedHost);
      else saveDatabaseUuid(manifestPath, id, selectedHost);
      saved.add(kind);
    }
    const input = {
      ...prepared,
      saveResourceId,
      migration: { clock, deadline, saveId: (id: string) => writeMigrationId(manifestPath, id) },
      ...(options.wait === true ? { deploymentIdTimeoutSeconds: timeoutSeconds } : {}),
    };
    if (manifest.database.migrations && !json)
      io.writeOut("Waiting for database migrations before deploying the web application...\n");
    const result = await target.deploy(input);
    try {
      if (result.database?.action === "created") {
        saveResourceId("database", result.database.uuid);
      }
    } finally {
      if (result.created) {
        saveResourceId("application", result.serviceUuid);
      }
    }
    if (!json) {
      writeHuman(io, result, host, target.sharedDomainNote);
    }
    let waited: WaitResult | undefined;
    if (options.wait === true && result.deploymentUuid === null) {
      throw new DeployFailedError(
        `${host.label} did not start the deployment within ${timeoutSeconds} s. It is still queued.`,
      );
    }
    if (options.wait === true && result.deploymentUuid !== null && result.url !== null) {
      if (!json) {
        io.writeOut(
          `Waiting for deployment ${result.deploymentUuid} (up to ${timeoutSeconds} s)...\n`,
        );
      }
      waited = await waitForDeployment({
        hostLabel: host.label,
        deploymentUuid: result.deploymentUuid,
        url: result.url,
        timeoutSeconds: manifest.database.migrations
          ? Math.max(0, (deadline - clock.now()) / 1000)
          : timeoutSeconds,
        readStatus: (uuid) => target.deploymentStatus(input, uuid),
        fetch: deps.fetch ?? globalThis.fetch,
        clock: deps.clock ?? realClock,
      });
      if (!json) {
        io.writeOut(`Deployment ${result.deploymentUuid} ${waited.deploymentStatus}.\n`);
        io.writeOut(`${waited.probe.url} answered HTTP ${waited.probe.status}.\n`);
      }
    }
    if (json) {
      const data: JsonObject = {
        host: host.id,
        serviceUuid: result.serviceUuid,
        created: result.created,
        url: result.url,
        domains: [...result.domains],
        deploymentUuid: result.deploymentUuid,
        domainConflicts: [...result.domainConflicts],
        crons: {
          tasks: result.crons.tasks.map((task) => ({ ...task })),
          warnings: [...result.crons.warnings],
        },
        database: result.database === null ? null : { ...result.database },
        backup:
          result.backup === null ? null : { ...result.backup, deleted: [...result.backup.deleted] },
      };
      if (envFile !== undefined && options.envFile !== undefined) {
        data.envFile = {
          path: options.envFile,
          used: envFile.used,
          ignored: envFile.ignored,
          setByDeploy: envFile.setByDeploy,
          trackedByGit: envFile.trackedByGit,
        };
      }
      if (waited !== undefined) {
        data.wait = {
          deploymentStatus: waited.deploymentStatus,
          probe: { url: waited.probe.url, status: waited.probe.status },
        };
      }
      writeCronWarnings(io, result);
      writeJsonEnvelope(io, { command: "deploy", status: "success", data });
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
      return fail(
        io,
        json,
        error.code,
        options.dryRun ? error.message : savedUuidMessage(manifestPath, error, host, saved),
      );
    }
    const message = `Deployment failed. Check the local files and ${host?.label ?? "host"} deployment logs.`;
    return fail(io, json, "DEPLOY_FAILED", message);
  }
}

function parseTimeout(value: string | undefined): number | undefined {
  if (value === undefined) {
    return DEFAULT_WAIT_TIMEOUT_SECONDS;
  }
  const seconds = Number(value);
  return Number.isInteger(seconds) && seconds > 0 ? seconds : undefined;
}

function writeHuman(
  io: ProgramIO,
  result: TargetDeployResult,
  host: ManifestHost,
  sharedDomainNote: string,
): void {
  if (result.database?.action === "created") {
    io.writeOut(`Created ${host.label} database ${result.database.uuid}.\n`);
    io.writeOut(`Saved ${host.fields.database} in ${MANIFEST_FILENAME}.\n`);
  }
  const verb = result.created ? "Created" : "Updated";
  io.writeOut(`${verb} ${host.label} application ${result.serviceUuid}.\n`);
  if (result.deploymentUuid !== null) {
    io.writeOut(`Started ${host.label} deployment ${result.deploymentUuid}.\n`);
  } else {
    io.writeOut(`Queued a ${host.label} deployment. It has not started yet.\n`);
  }
  if (result.url !== null) {
    io.writeOut(`Public URL: ${result.url}\n`);
  }
  if (result.created) {
    io.writeOut(`Saved ${host.fields.application} in ${MANIFEST_FILENAME}.\n`);
  }
  for (const task of result.crons.tasks) {
    if (task.action !== "unchanged") {
      const verb = task.action.charAt(0).toUpperCase() + task.action.slice(1);
      io.writeOut(`${verb} scheduled task for cron ${task.path} (${task.schedule}).\n`);
    }
  }
  if (result.backup !== null && result.backup.action !== "unchanged") {
    const verb = result.backup.action === "created" ? "Created" : "Updated";
    io.writeOut(
      `${verb} backup schedule ${result.backup.uuid} (${result.backup.schedule}) to S3 storage ${result.backup.storage}.\n`,
    );
  }
  for (const uuid of result.backup?.deleted ?? []) {
    io.writeOut(`Deleted duplicate backup schedule ${uuid}.\n`);
  }
  for (const conflict of result.domainConflicts) {
    io.writeErr(`Warning: ${conflict}. ${sharedDomainNote}\n`);
  }
  writeCronWarnings(io, result);
}

function writeCronWarnings(io: ProgramIO, result: TargetDeployResult): void {
  for (const warning of result.crons.warnings) {
    io.writeErr(`Warning: ${warning}\n`);
  }
}

function saveCreatedUuid(manifestPath: string, serviceUuid: string, host: ManifestHost): void {
  try {
    writeApplicationUuid(manifestPath, serviceUuid);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "could not save the application uuid";
    throw new DeployFailedError(
      `${host.label} application ${serviceUuid} was created but ${host.fields.application} was not saved. ${detail}`,
    );
  }
}

function saveDatabaseUuid(manifestPath: string, databaseUuid: string, host: ManifestHost): void {
  try {
    writeDatabaseUuid(manifestPath, databaseUuid);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "could not save the database uuid";
    throw new DeployFailedError(
      `${host.label} database ${databaseUuid} was created but ${host.fields.database} was not saved: set it by hand before the next deploy. ${detail}`,
    );
  }
}

function savedUuidMessage(
  manifestPath: string,
  error: DeployPrerequisiteError | DeployFailedError,
  host: ManifestHost | undefined,
  saved: ReadonlySet<"application" | "database">,
): string {
  if (host === undefined) {
    return error.message;
  }
  let message = error.message;
  if (error.databaseUuid !== undefined) {
    try {
      if (!saved.has("database")) writeDatabaseUuid(manifestPath, error.databaseUuid);
      message = `${message} Saved ${host.fields.database} in ${MANIFEST_FILENAME}.`;
    } catch (saveError) {
      const detail = saveError instanceof Error ? saveError.message : "could not save it";
      message = `${message} ${host.fields.database} was not saved: set it to ${error.databaseUuid} by hand. ${detail}`;
    }
  }
  if (saved.has("application"))
    return `${message} Saved ${host.fields.application} in ${MANIFEST_FILENAME}.`;
  return savedApplicationMessage(manifestPath, error, message, host);
}

function savedApplicationMessage(
  manifestPath: string,
  error: DeployPrerequisiteError | DeployFailedError,
  message: string,
  host: ManifestHost,
): string {
  if (error.serviceUuid === undefined) {
    return message;
  }
  try {
    writeApplicationUuid(manifestPath, error.serviceUuid);
  } catch (saveError) {
    const detail =
      saveError instanceof Error ? saveError.message : "could not save the application uuid";
    return `${message} ${detail}`;
  }
  return `${message} Saved ${host.fields.application} in ${MANIFEST_FILENAME}.`;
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

/** Names only, on stderr so `--json` stdout stays one envelope. Values are never printed. */
function writeEnvFileNotes(
  io: ProgramIO,
  path: string,
  envFile: EnvFileValues,
  host: ManifestHost,
): void {
  if (envFile.ignored.length > 0) {
    io.writeErr(`Ignored in ${path} (not in epsylon.yaml): ${envFile.ignored.join(", ")}.\n`);
  }
  if (envFile.setByDeploy.length > 0) {
    io.writeErr(
      `Ignored in ${path} (deploy sets them for the ${host.label} Postgres): ${envFile.setByDeploy.join(", ")}.\n`,
    );
  }
  if (envFile.trackedByGit) {
    io.writeErr(
      `Warning: git tracks ${path}. Its values may already be in the repository history; remove it from git and rotate the secrets.\n`,
    );
  }
}
