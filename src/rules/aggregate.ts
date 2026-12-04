import type { CommandStatus } from "../output/json.js";
import type { RuleResult } from "./result.js";

export interface CheckSummary {
  pass: number;
  fail: number;
  unverifiable: number;
  not_applicable: number;
}

/**
 * Global status from ADR-0005. `--strict` counts an unverifiable error-severity
 * rule as a failure for this status only; the rule outcome itself stays unchanged.
 */
export function aggregateCheck(
  results: readonly RuleResult[],
  strict: boolean,
): {
  status: Extract<CommandStatus, "success" | "partial" | "error">;
  summary: CheckSummary;
} {
  const summary: CheckSummary = { pass: 0, fail: 0, unverifiable: 0, not_applicable: 0 };
  for (const result of results) {
    summary[result.outcome] += 1;
  }

  const promoted = results.filter((result) => countsAsFailure(result, strict));
  const errorFailure = promoted.some((result) => result.severity === "error");
  if (errorFailure) {
    return { status: "error", summary };
  }
  if (promoted.length > 0) {
    return { status: "partial", summary };
  }
  return { status: "success", summary };
}

function countsAsFailure(result: RuleResult, strict: boolean): boolean {
  if (result.outcome === "fail") {
    return true;
  }
  return strict && result.outcome === "unverifiable" && result.severity === "error";
}
