/**
 * Compliance rule loader (ADR-0005, ADR-0006).
 * Bundled definitions stay in package-root `rules/*.yaml`. Evaluators are separate.
 */

export type { ThirdPartyPackage } from "./catalog.js";
export { loadThirdPartyCatalogue } from "./catalog.js";
export {
  backupsEu,
  dataVolumesIdentified,
  encryptionAtRest,
  evaluateDeclaredRule,
  evaluateDeclaredRules,
  hostingRegionEu,
  logRetentionBounded,
} from "./evaluators/declared.js";
export type { EvaluationInput } from "./evaluators/static.js";
export {
  databaseNotPublic,
  evaluateStaticRule,
  evaluateStaticRules,
  secretsNotInRepo,
  thirdPartyDataEu,
  tlsPublicEntrypoints,
} from "./evaluators/static.js";
export {
  bundledRulesDirectory,
  loadBundledRules,
  loadRules,
  RULES_INVALID,
  RulesLoadError,
} from "./load.js";
export type { RuleOutcome, RuleResult } from "./result.js";
export type { RuleDefinition, RuleId } from "./schema.js";
export { RULE_CATALOGUE, RULE_IDS, ruleDefinitionSchema } from "./schema.js";
