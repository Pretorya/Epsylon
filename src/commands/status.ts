import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Command } from "commander";
import type { ProgramIO } from "../io.js";
import { MANIFEST_FILENAME, readManifestFile } from "../manifest/document.js";
import { ManifestValidationError } from "../manifest/errors.js";
import { manifestHost } from "../manifest/host.js";
import type { JsonObject } from "../output/json.js";
import { EXIT_ERROR, EXIT_SUCCESS, writeJsonEnvelope } from "../output/json.js";
import { createTarget } from "../targets/create.js";
import { DeployFailedError, DeployPrerequisiteError } from "../targets/errors.js";
import { type Diagnostic, describeDiagnostic } from "../targets/failures.js";
import type { BackupStatus, CronTaskStatus, DeploymentSummary } from "../targets/target.js";
import { healthDiagnostic, probeOutcome } from "./deploy-health.js";
import { MANIFEST_MISSING } from "./plan.js";
import {
  describeProbe,
  displayDomain,
  hostnameOf,
  type ProbeDependencies,
  type ProbeResult,
  probeHostname,
  probeSettings,
} from "./probe.js";
import { stepByName } from "./steps.js";

interface StatusOptions {
  json?: boolean;
  cwd?: string;
  /** `true` probes the application's first domain; a string names another hostname. */
  probe?: string | boolean;
  probePath?: string;
  expectStatus?: string;
  /** Compare the application with `epsylon.yaml` (#143). */
  drift?: boolean;
  /** With `drift`, exit 1 when there is any difference. */
  strict?: boolean;
}

/** `status --drift --strict` found differences between `epsylon.yaml` and the host. */
export const DRIFT_DETECTED = "DRIFT_DETECTED";

/** `status --probe` found the hostname not pointing at the server, or HTTPS not ready. */
export const PROBE_FAILED = "PROBE_FAILED";

export interface StatusDependencies {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** DNS and HTTPS for `--probe`; tests pass fakes. */
  probe?: ProbeDependencies;
}

export function registerStatus(program: Command, io: ProgramIO): void {
  program
    .command(stepByName("status").name)
    .description(stepByName("status").description)
    .option("--json", "print machine-readable JSON output")
    .option("--cwd <path>", "read the manifest in another directory", process.cwd())
    .option(
      "--probe [hostname]",
      "check that the hostname (default: the application's domain) resolves to the server and answers HTTPS with a trusted certificate",
    )
    .option("--probe-path <path>", "with --probe, GET a public path on the same host (default: /)")
    .option(
      "--expect-status <codes>",
      "with --probe, accept these comma-separated HTTP codes (default: 2xx/3xx)",
    )
    .option("--drift", "list what differs between epsylon.yaml and the deployed application")
    .option("--strict", "with --drift, exit 1 when anything differs (for CI)")
    .action(async (options: StatusOptions) => {
      process.exitCode = await runStatus(options, io);
    });
}

/**
 * Reads the application saved in the manifest and its most recent deployment. Changes nothing.
 * Needs the host's API credentials and URL, like `deploy`.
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

  if (options.strict === true && options.drift !== true) {
    return fail(io, json, "DEPLOY_PREREQUISITE", "--strict only works with --drift.");
  }

  const probing = options.probe !== undefined && options.probe !== false;
  if (!probing && (options.probePath !== undefined || options.expectStatus !== undefined))
    return fail(
      io,
      json,
      "DEPLOY_PREREQUISITE",
      "--probe-path and --expect-status require --probe.",
    );
  const settings = probeSettings(options.probePath, options.expectStatus);
  if (typeof settings === "string") return fail(io, json, "DEPLOY_PREREQUISITE", settings);
  const selectedHost =
    typeof options.probe === "string" ? hostnameOf(options.probe, true) : undefined;
  if (selectedHost === null)
    return fail(io, json, "DEPLOY_PREREQUISITE", "Pass a valid hostname to --probe.");

  try {
    const manifest = readManifestFile(manifestPath);
    const host = manifestHost(manifest);
    if (host.applicationId === null) {
      return fail(
        io,
        json,
        "DEPLOY_PREREQUISITE",
        `${host.fields.application} is not set. Run epsylon deploy first: it saves the application uuid.`,
      );
    }
    const target = createTarget(manifest, { fetch: deps.fetch });
    const input = { cwd, manifest, env };
    const application = await target.status(input, { drift: options.drift === true });
    const last = await target.lastDeployment(input, application.serviceUuid);
    const crons = await target.cronTasks(input, application.serviceUuid);
    const database = await target.database(input);
    const backup = await target.backup(input);
    const drift = options.drift === true ? await target.drift(input) : undefined;
    const driftFailed = options.strict === true && drift !== undefined && drift.items.length > 0;
    const driftError =
      driftFailed && drift
        ? driftMessage(
            drift.items.length,
            host.label,
            drift.items.some((item) => item.kind === "server-mismatch"),
          )
        : undefined;
    let probe: ProbeResult | undefined;
    if (probing) {
      const hostname = selectedHost ?? firstHost(application.domains);
      if (hostname === null) {
        return fail(
          io,
          json,
          "DEPLOY_PREREQUISITE",
          "The application has no domain to probe. Pass one: epsylon status --probe <hostname>.",
        );
      }
      const server = await target.serverHost(input, application.serviceUuid);
      probe = await probeHostname(hostname, server, deps.probe, settings);
    }
    const probeFailed = probe !== undefined && !probe.ok;
    let diagnostic: Diagnostic | undefined;
    if (probe && !probe.ok) {
      // A custom hostname can refer to an entirely different deployment.
      const current = application.domains.some((domain) => hostnameOf(domain) === probe?.hostname);
      diagnostic = await healthDiagnostic(
        { outcome: probeOutcome(probe), attempts: 1, probe },
        current && last?.status === "finished"
          ? (ms) =>
              target.startupDiagnostic(input, application.serviceUuid, last.deploymentUuid, ms)
          : undefined,
      );
    }
    const domains = probing ? application.domains.map(displayDomain) : [...application.domains];

    if (json) {
      const data: JsonObject = {
        host: host.id,
        applicationUuid: application.serviceUuid,
        domains,
        lastDeployment:
          last === null
            ? null
            : {
                deploymentUuid: last.deploymentUuid,
                status: last.status,
                createdAt: last.createdAt,
              },
        crons: crons.map((task) => ({ ...task })),
        database: database === null ? null : { ...database },
        backup: backup === null ? null : (JSON.parse(JSON.stringify(backup)) as JsonObject),
      };
      if (application.placements) data.placements = application.placements.map((p) => ({ ...p }));
      if (diagnostic) data.diagnostic = diagnostic;
      if (probe !== undefined) {
        data.probe = JSON.parse(JSON.stringify(probe)) as JsonObject;
      }
      if (drift !== undefined) {
        data.drift = {
          items: drift.items.map((item) => ({ ...item })),
          skipped: [...drift.skipped],
        };
      }
      const errors = [
        ...(probeFailed && probe !== undefined
          ? [{ code: PROBE_FAILED, message: probeMessage(probe) }]
          : []),
        ...(driftError ? [{ code: DRIFT_DETECTED, message: driftError }] : []),
      ];
      writeJsonEnvelope(io, {
        command: "status",
        status: errors.length > 0 ? "error" : "success",
        data,
        ...(errors.length > 0 ? { errors } : {}),
      });
    } else {
      io.writeOut(`${host.label} application ${application.serviceUuid}.\n`);
      for (const p of application.placements ?? []) {
        if (!drift && p.observedServerId === null && !p.unverifiable && p.expectedServerId === null)
          continue;
        const observed =
          p.observedServerId === undefined ? "unknown" : (p.observedServerId ?? "local");
        const expected = drift ? `, expected ${p.expectedServerId ?? "local"}` : "";
        io.writeOut(
          `Placement of ${p.resource} ${p.id}: ${observed}${expected}.${p.unverifiable ? ` Unverifiable. ${p.unverifiable}` : ""}\n`,
        );
      }
      io.writeOut(`Domains: ${domains.length === 0 ? "none" : domains.join(", ")}\n`);
      io.writeOut(`Last deployment: ${describe(last)}\n`);
      for (const task of crons) {
        io.writeOut(`Cron ${task.path} (${task.schedule}): ${describeCron(task)}\n`);
      }
      if (database !== null) {
        const visibility = database.isPublic ? ", PUBLIC" : "";
        io.writeOut(
          `Database ${database.uuid} (${database.name}): ${database.status ?? "status unknown"}${visibility}\n`,
        );
      }
      if (backup !== null) {
        io.writeOut(`${describeBackup(backup, host.label)}\n`);
        if (backup.executionWarning) io.writeErr(`Warning: ${backup.executionWarning}\n`);
      }
      if (probe !== undefined) {
        io.writeOut(`${describeProbe(probe, host.label).join("\n")}\n`);
        if (probeFailed) {
          io.writeErr(`${probeMessage(probe)}\n`);
          if (diagnostic) io.writeErr(`${describeDiagnostic(diagnostic)}\n`);
        }
      }
      if (drift !== undefined) {
        io.writeOut(
          drift.items.length === 0
            ? "Drift: none.\n"
            : `Drift: ${drift.items.length} ${drift.items.length === 1 ? "difference" : "differences"}.\n`,
        );
        for (const item of drift.items) {
          io.writeOut(`  ${item.kind}: ${item.detail}\n`);
        }
        for (const reason of drift.skipped) {
          io.writeOut(`  skipped ${reason}\n`);
        }
        if (driftError) io.writeErr(`${driftError}\n`);
      }
    }
    return probeFailed || driftFailed ? EXIT_ERROR : EXIT_SUCCESS;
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

function firstHost(domains: readonly string[]): string | null {
  const first = domains[0];
  return first === undefined ? null : hostnameOf(first);
}

function probeMessage(probe: ProbeResult): string {
  return `${probe.hostname} is not ready: ${probe.failureReason}.`;
}

function driftMessage(count: number, hostLabel: string, placement: boolean): string {
  if (placement)
    return `Server placement differs from epsylon.yaml on ${hostLabel}. Check the saved IDs and restore the original selection or migrate separately.`;
  return `${count} ${count === 1 ? "difference" : "differences"} between epsylon.yaml and ${hostLabel}. Run epsylon deploy to apply the manifest, or update epsylon.yaml.`;
}

function describeBackup(backup: BackupStatus, hostLabel: string): string {
  if (backup.uuid === null) {
    return `Backup to S3 storage ${backup.storage}: no schedule in ${hostLabel}. Run epsylon deploy.`;
  }
  const state = backup.enabled === false ? ", disabled" : "";
  const last = backup.lastRun;
  const run =
    last === null
      ? "never ran"
      : `last run ${last.status}${last.createdAt === null ? "" : ` at ${last.createdAt}`}${last.size === null ? "" : `, ${last.size} bytes`}`;
  return `Backup ${backup.uuid} (${backup.schedule}) to S3 storage ${backup.storage}${state}: ${run}`;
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
