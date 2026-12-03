import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, YAMLParseError } from "yaml";
import * as z from "zod";
import { bundledRulesDirectory, RULES_INVALID, RulesLoadError } from "./load.js";

const catalogueSchema = z.strictObject({
  packages: z.array(
    z.strictObject({
      name: z.string().min(1),
      category: z.string().min(1),
      defaultSeverity: z.enum(["error", "warning", "info"]),
    }),
  ),
});

export interface ThirdPartyPackage {
  name: string;
  category: string;
  defaultSeverity: "error" | "warning" | "info";
}

/** Bundled `rules/catalog/third-party-saas.yaml` (ADR-0006). */
export function loadThirdPartyCatalogue(
  rulesDirectory: string = bundledRulesDirectory(),
): readonly ThirdPartyPackage[] {
  const filePath = join(rulesDirectory, "catalog", "third-party-saas.yaml");
  let value: unknown;
  try {
    value = parse(readFileSync(filePath, "utf8"), { uniqueKeys: true });
  } catch (error) {
    if (error instanceof YAMLParseError) {
      throw new RulesLoadError(`${RULES_INVALID}: ${error.message}`);
    }
    throw error;
  }
  const parsed = catalogueSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new RulesLoadError(`third-party catalogue: ${issue?.message ?? "invalid catalogue"}`);
  }
  return parsed.data.packages;
}
