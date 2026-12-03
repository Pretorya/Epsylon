import * as z from "zod";

/**
 * Bundled rule catalogue from ADR-0006. Order is the check order.
 * Severity and evidence are the defaults shipped in `rules/*.yaml`.
 */
export const RULE_CATALOGUE = [
  { id: "secrets-not-in-repo", severity: "error", evidence: "static" },
  { id: "tls-public-entrypoints", severity: "error", evidence: "static" },
  { id: "database-not-public", severity: "error", evidence: "static" },
  { id: "data-volumes-identified", severity: "warning", evidence: "mixed" },
  { id: "encryption-at-rest", severity: "warning", evidence: "declared" },
  { id: "backups-eu", severity: "warning", evidence: "declared" },
  { id: "hosting-region-eu", severity: "error", evidence: "declared" },
  { id: "log-retention-bounded", severity: "info", evidence: "declared" },
  { id: "third-party-data-eu", severity: "warning", evidence: "static" },
] as const;

export const RULE_IDS = RULE_CATALOGUE.map((rule) => rule.id);

const ruleId = z.enum([
  "secrets-not-in-repo",
  "tls-public-entrypoints",
  "database-not-public",
  "data-volumes-identified",
  "encryption-at-rest",
  "backups-eu",
  "hosting-region-eu",
  "log-retention-bounded",
  "third-party-data-eu",
]);

export const ruleDefinitionSchema = z.strictObject({
  id: ruleId,
  severity: z.enum(["error", "warning", "info"]),
  description: z.string().min(1),
  remediation: z.string().min(1),
  evaluator: z.string().regex(/^[a-z][A-Za-z0-9]*$/, { error: "evaluator key is invalid" }),
  evidence: z.enum(["static", "declared", "mixed"]),
});

export type RuleDefinition = z.infer<typeof ruleDefinitionSchema>;
export type RuleId = RuleDefinition["id"];
