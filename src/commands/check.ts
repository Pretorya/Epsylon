import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Command } from "commander";
import type { ProgramIO } from "../io.js";
import { MANIFEST_FILENAME, readManifestFile } from "../manifest/document.js";
import { ManifestValidationError } from "../manifest/errors.js";
import type { JsonObject } from "../output/json.js";
import { EXIT_ERROR, exitCodeForStatus, writeJsonEnvelope } from "../output/json.js";
import { aggregateCheck } from "../rules/aggregate.js";
import { evaluateRules } from "../rules/evaluate.js";
import { rulesForHost } from "../rules/host-text.js";
import { loadBundledRules } from "../rules/load.js";
import { COMPLIANCE_REPORT_RELATIVE_PATH, generateComplianceReport } from "../rules/report.js";
import type { RuleResult } from "../rules/result.js";
import { EPSYLON_VERSION } from "../version.js";
import { MANIFEST_MISSING } from "./plan.js";
import { stepByName } from "./steps.js";

interface CheckOptions {
  json?: boolean;
  strict?: boolean;
  cwd?: string;
  /** `true` for the default path, a string for a path relative to `cwd`. */
  report?: boolean | string;
  /** Report date, `YYYY-MM-DD`. Tests pin it; the CLI uses today. */
  date?: string;
}

export function registerCheck(program: Command, io: ProgramIO): void {
  program
    .command(stepByName("check").name)
    .description(stepByName("check").description)
    .option("--json", "print machine-readable JSON output")
    .option("--strict", "treat unverifiable error-severity rules as failures (for CI)")
    .option("--cwd <path>", "read the manifest in another directory", process.cwd())
    .option(
      "--report [path]",
      `also write a Markdown compliance report (default ${COMPLIANCE_REPORT_RELATIVE_PATH})`,
    )
    .action((options: CheckOptions) => {
      process.exitCode = runCheck(options, io);
    });
}

/** Load the manifest, run every bundled rule, and print a terminal table or JSON. */
export function runCheck(options: CheckOptions, io: ProgramIO): number {
  const cwd = resolve(options.cwd ?? process.cwd());
  const manifestPath = join(cwd, MANIFEST_FILENAME);
  const json = options.json === true;
  const strict = options.strict === true;

  if (!existsSync(manifestPath)) {
    const message = `${displayPath(manifestPath)} was not found. Run epsylon init first.`;
    return fail(io, json, MANIFEST_MISSING, message);
  }

  try {
    const manifest = readManifestFile(manifestPath);
    const rules = rulesForHost(loadBundledRules(), manifest);
    const results = evaluateRules(rules, { cwd, manifest });
    const { status, summary } = aggregateCheck(results, strict);
    let reportPath: string | undefined;
    if (options.report !== undefined && options.report !== false) {
      reportPath = resolve(
        cwd,
        typeof options.report === "string" ? options.report : COMPLIANCE_REPORT_RELATIVE_PATH,
      );
      const report = generateComplianceReport({
        projectName: manifest.project.name,
        epsylonVersion: EPSYLON_VERSION,
        date: options.date ?? new Date().toISOString().slice(0, 10),
        strict,
        status,
        summary,
        rules,
        results,
      });
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, report, "utf8");
    }
    if (json) {
      const data: JsonObject = {
        summary: { ...summary },
        rules: results.map(ruleJson),
      };
      if (strict) {
        data.strict = true;
      }
      if (reportPath !== undefined) {
        data.reportPath = reportPath;
      }
      writeJsonEnvelope(io, { command: "check", status, data });
    } else {
      io.writeOut(formatReport(results));
      if (reportPath !== undefined) {
        io.writeOut(`\nWrote ${displayPath(reportPath)}\n`);
      }
    }
    return exitCodeForStatus(status);
  } catch (error) {
    if (error instanceof ManifestValidationError) {
      if (json) {
        writeJsonEnvelope(io, { command: "check", status: "error", errors: error.errors });
      } else {
        io.writeErr(`${error.errors.map((item) => item.message).join("\n")}\n`);
      }
      return EXIT_ERROR;
    }
    const message = error instanceof Error ? error.message : "check failed";
    return fail(io, json, "CHECK_FAILED", message);
  }
}

function ruleJson(result: RuleResult): JsonObject {
  const item: JsonObject = {
    id: result.id,
    outcome: result.outcome,
    severity: result.severity,
    message: result.message,
    evidence: result.evidence,
  };
  if (result.remediation !== undefined) {
    item.remediation = result.remediation;
  }
  return item;
}

function formatReport(results: readonly RuleResult[]): string {
  const lines = results.map((result) => {
    const line = [
      result.id.padEnd(26),
      result.outcome.padEnd(14),
      result.severity.padEnd(8),
      result.evidence.padEnd(8),
      result.message,
    ].join(" ");
    if (result.remediation === undefined) {
      return line;
    }
    return `${line}\n  ${result.remediation}`;
  });
  return `${lines.join("\n")}\n`;
}

function fail(io: ProgramIO, json: boolean, code: string, message: string): number {
  if (json) {
    writeJsonEnvelope(io, {
      command: "check",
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
