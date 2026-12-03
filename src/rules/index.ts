/**
 * Compliance rule loader (ADR-0005, ADR-0006).
 * Bundled definitions stay in package-root `rules/*.yaml`. Evaluators are separate.
 */
export {
  bundledRulesDirectory,
  loadBundledRules,
  loadRules,
  RULES_INVALID,
  RulesLoadError,
} from "./load.js";
export type { RuleDefinition, RuleId } from "./schema.js";
export { RULE_CATALOGUE, RULE_IDS, ruleDefinitionSchema } from "./schema.js";
