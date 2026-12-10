import type { RuleDefinition, RuleId } from "./schema.js";

export type RuleOutcome = "pass" | "fail" | "unverifiable" | "not_applicable";

export type RuleEvidence = RuleDefinition["evidence"];

/** One rule result (ADR-0005). `remediation` is set for `fail` and `unverifiable`. */
export interface RuleResult {
  id: RuleId;
  outcome: RuleOutcome;
  severity: RuleDefinition["severity"];
  message: string;
  remediation?: string;
  evidence: RuleEvidence;
}

export function ruleResult(
  rule: RuleDefinition,
  outcome: RuleOutcome,
  message: string,
  remediation?: string,
  /** How this result was reached, when it differs from the rule's default (ADR-0005). */
  evidence: RuleResult["evidence"] = rule.evidence,
): RuleResult {
  const result: RuleResult = {
    id: rule.id,
    outcome,
    severity: rule.severity,
    message,
    evidence,
  };
  if (outcome === "fail" || outcome === "unverifiable") {
    result.remediation = remediation ?? rule.remediation;
  }
  return result;
}
