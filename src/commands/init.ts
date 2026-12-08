import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Command } from "commander";
import { detectDatabase } from "../detectors/database.js";
import { detectEnvironment } from "../detectors/environment.js";
import { mergeFragments } from "../detectors/merge.js";
import { detectStack, UNSUPPORTED_STACK, UnsupportedStackError } from "../detectors/stack.js";
import { detectVercel } from "../detectors/vercel.js";
import type { ProgramIO } from "../io.js";
import { MANIFEST_FILENAME, writeManifestFile } from "../manifest/document.js";
import { ManifestValidationError, manifestIssuesToErrors } from "../manifest/errors.js";
import { MANIFEST_SCHEMA_VERSION, type ManifestV1, manifestV1Schema } from "../manifest/schema.js";
import type { JsonObject } from "../output/json.js";
import { EXIT_ERROR, EXIT_SUCCESS, writeJsonEnvelope } from "../output/json.js";
import { stepByName } from "./steps.js";

/** JSON envelope code when `epsylon.yaml` is already present and `--force` was not passed. */
export const MANIFEST_EXISTS = "MANIFEST_EXISTS";

interface InitOptions {
  json?: boolean;
  force?: boolean;
  cwd?: string;
}

export function registerInit(program: Command, io: ProgramIO): void {
  program
    .command(stepByName("init").name)
    .description(stepByName("init").description)
    .option("--json", "print machine-readable JSON output")
    .option("--force", "overwrite an existing epsylon.yaml")
    .option("--cwd <path>", "analyse another directory", process.cwd())
    .action((options: InitOptions) => {
      process.exitCode = runInit(options, io);
    });
}

/** Detect the repo, validate, and write `epsylon.yaml`. An existing file is left untouched without `--force`. */
export function runInit(options: InitOptions, io: ProgramIO): number {
  const cwd = resolve(options.cwd ?? process.cwd());
  const filePath = join(cwd, MANIFEST_FILENAME);
  const manifestPath = displayPath(filePath);
  const json = options.json === true;

  if (existsSync(filePath) && options.force !== true) {
    const message = `${manifestPath} already exists. Re-run with --force to replace it.`;
    return fail(io, json, MANIFEST_EXISTS, message);
  }

  try {
    const manifest = buildManifest(cwd);
    writeManifestFile(filePath, manifest);
    const warnings = detectionWarnings(manifest.stack.packageManager, manifest.stack.nextVersion);
    if (json) {
      const data: JsonObject = { manifestPath };
      if (warnings.length > 0) {
        data.warnings = warnings;
      }
      writeJsonEnvelope(io, { command: "init", status: "success", data });
    } else {
      io.writeOut(`Wrote ${manifestPath}\n`);
      for (const warning of warnings) {
        io.writeErr(`warning: ${warning}\n`);
      }
    }
    return EXIT_SUCCESS;
  } catch (error) {
    if (error instanceof UnsupportedStackError) {
      return fail(io, json, UNSUPPORTED_STACK, error.message, error.detectedFramework);
    }
    if (error instanceof ManifestValidationError) {
      if (json) {
        writeJsonEnvelope(io, { command: "init", status: "error", errors: error.errors });
      } else {
        io.writeErr(`${error.errors.map((item) => item.message).join("\n")}\n`);
      }
      return EXIT_ERROR;
    }
    const message = error instanceof Error ? error.message : "init failed";
    return fail(io, json, "INIT_FAILED", message);
  }
}

function buildManifest(cwd: string) {
  const draft = mergeFragments(
    detectStack(cwd),
    detectDatabase(cwd),
    detectEnvironment(cwd),
    detectVercel(cwd),
    {
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      compliance: { hosting: { region: null } },
      target: { coolify: { apiUrl: null, teamSlug: null, applicationUuid: null } },
    },
  );
  const parsed = manifestV1Schema.safeParse(draft);
  if (!parsed.success) {
    throw new ManifestValidationError(manifestIssuesToErrors(parsed.error.issues));
  }
  return withCronSecret(parsed.data);
}

/**
 * Vercel sends `Authorization: Bearer $CRON_SECRET` to cron routes, and the Coolify tasks do the
 * same (ADR-0009), so declare it as an optional secret when there are crons.
 */
function withCronSecret(manifest: ManifestV1): ManifestV1 {
  const variables = manifest.environment.variables;
  if (
    manifest.vercel.crons.length === 0 ||
    variables.some((variable) => variable.name === "CRON_SECRET")
  ) {
    return manifest;
  }
  const withSecret = [...variables, { name: "CRON_SECRET", required: false, secret: true }].sort(
    (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  return { ...manifest, environment: { ...manifest.environment, variables: withSecret } };
}

function detectionWarnings(packageManager: string, nextVersion: string | null): string[] {
  const warnings: string[] = [];
  if (packageManager === "unknown") {
    warnings.push("Package manager was not detected; set stack.packageManager in epsylon.yaml.");
  }
  if (nextVersion === null) {
    warnings.push("Next.js version was not detected; set stack.nextVersion in epsylon.yaml.");
  }
  return warnings;
}

function fail(
  io: ProgramIO,
  json: boolean,
  code: string,
  message: string,
  detectedFramework?: string,
): number {
  if (json) {
    const envelope = {
      command: "init",
      status: "error" as const,
      errors: [{ code, message }],
      ...(detectedFramework === undefined ? {} : { data: { detectedFramework } }),
    };
    writeJsonEnvelope(io, envelope);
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
