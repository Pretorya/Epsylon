import { type HostId, manifestHost } from "../manifest/host.js";
import type { ManifestV1 } from "../manifest/schema.js";
import type { RuleDefinition } from "./schema.js";

/** Keys of the `backup` block, for a remediation. */
const BACKUP_KEYS: Readonly<Record<HostId, string>> = {
  coolify: "storage, schedule, retentionDays",
  dokploy: "destinationId, schedule, keepLast",
};

/** The YAML texts are shared by every host: `{host}` and `{backup}` stand for its own names. */
export function rulesForHost(
  rules: readonly RuleDefinition[],
  manifest: ManifestV1,
): RuleDefinition[] {
  const host = manifestHost(manifest);
  const fill = (text: string) =>
    text
      .replaceAll("{host}", host.label)
      .replaceAll("{backup}", `${host.fields.backup} (${BACKUP_KEYS[host.id]})`);
  return rules.map((rule) => ({
    ...rule,
    description: fill(rule.description),
    remediation: fill(rule.remediation),
  }));
}
