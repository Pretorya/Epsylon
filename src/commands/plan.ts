import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Command } from "commander";
import { scanEnv } from "../detectors/env-scan.js";
import { migrationMessage, migrationRisks } from "../detectors/migrations.js";
import { generatePlanFiles } from "../generators/migration.js";
import type { ProgramIO } from "../io.js";
import { MANIFEST_FILENAME, readManifestFile } from "../manifest/document.js";
import { ManifestValidationError } from "../manifest/errors.js";
import type { JsonObject } from "../output/json.js";
import { EXIT_ERROR, EXIT_SUCCESS, writeJsonEnvelope } from "../output/json.js";
import { buildDiagnostics, buildMessages } from "./build-inputs.js";
import { installDiagnostics } from "./install.js";
import { stepByName } from "./steps.js";

/** JSON envelope code when `epsylon.yaml` is missing. */
export const MANIFEST_MISSING = "MANIFEST_MISSING";

interface PlanOptions {
  json?: boolean;
  cwd?: string;
}

export function registerPlan(program: Command, io: ProgramIO): void {
  program
    .command(stepByName("plan").name)
    .description(stepByName("plan").description)
    .option("--json", "print machine-readable JSON output")
    .option("--cwd <path>", "read the manifest in another directory", process.cwd())
    .action((options: PlanOptions) => {
      process.exitCode = runPlan(options, io);
    });
}

/** Read `epsylon.yaml` and write the Docker files plus `MIGRATION.md` under `.epsylon/`. */
export function runPlan(options: PlanOptions, io: ProgramIO): number {
  const cwd = resolve(options.cwd ?? process.cwd());
  const manifestPath = join(cwd, MANIFEST_FILENAME);
  const json = options.json === true;

  if (!existsSync(manifestPath)) {
    const message = `${displayPath(manifestPath)} was not found. Run epsylon init first.`;
    return fail(io, json, MANIFEST_MISSING, message);
  }

  try {
    const manifest = readManifestFile(manifestPath);
    const install = installDiagnostics(cwd, manifest);
    const data: JsonObject = { ...install.data };
    if (install.warnings.length) data.warnings = install.warnings;
    if (!json) {
      io.writeOut(`${install.summary}\n`);
      for (const warning of install.warnings) io.writeErr(`warning: ${warning}\n`);
    }
    const risks = migrationRisks(cwd);
    if (risks.length) {
      if (json)
        writeJsonEnvelope(io, {
          command: "plan",
          status: "error",
          data: { ...data, migrationRisks: risks },
          errors: risks.map((risk) => ({ code: "PLAN_FAILED", message: migrationMessage(risk) })),
        });
      else for (const risk of risks) io.writeErr(`${migrationMessage(risk)}\n`);
      return EXIT_ERROR;
    }
    const diagnostics = buildDiagnostics(scanEnv(cwd).buildInputs, manifest);
    const files = generatePlanFiles(manifest, install.overrides);
    const outputs: string[] = [];
    for (const file of files) {
      const filePath = join(cwd, file.relativePath);
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, file.contents, "utf8");
      outputs.push(displayPath(filePath));
    }
    if (json) {
      data.outputs = outputs;
      if (diagnostics.length) data.buildInputs = diagnostics;
      writeJsonEnvelope(io, { command: "plan", status: "success", data });
    } else {
      for (const message of buildMessages(diagnostics)) io.writeErr(`warning: ${message}\n`);
      for (const output of outputs) {
        io.writeOut(`Wrote ${output}\n`);
      }
    }
    return EXIT_SUCCESS;
  } catch (error) {
    if (error instanceof ManifestValidationError) {
      if (json) {
        writeJsonEnvelope(io, { command: "plan", status: "error", errors: error.errors });
      } else {
        io.writeErr(`${error.errors.map((item) => item.message).join("\n")}\n`);
      }
      return EXIT_ERROR;
    }
    const message = error instanceof Error ? error.message : "plan failed";
    return fail(io, json, "PLAN_FAILED", message);
  }
}

function fail(io: ProgramIO, json: boolean, code: string, message: string): number {
  if (json) {
    writeJsonEnvelope(io, {
      command: "plan",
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
