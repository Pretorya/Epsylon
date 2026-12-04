import { evaluateDeclaredRule } from "./evaluators/declared.js";
import { type EvaluationInput, evaluateStaticRule } from "./evaluators/static.js";
import type { RuleResult } from "./result.js";
import type { RuleDefinition } from "./schema.js";

/** Runs every bundled rule in catalogue order. */
export function evaluateRules(
  rules: readonly RuleDefinition[],
  input: EvaluationInput,
): readonly RuleResult[] {
  return rules.map((rule) => {
    if (rule.evidence === "static") {
      return evaluateStaticRule(rule, input);
    }
    return evaluateDeclaredRule(rule, input);
  });
}
