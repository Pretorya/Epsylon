import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, YAMLParseError } from "yaml";
import * as z from "zod";
import { bundledRulesDirectory, RULES_INVALID, RulesLoadError } from "./load.js";

const packageName = z.string().regex(/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/);
const serviceSchema = z.strictObject({
  service: z.string().trim().min(1),
  name: packageName,
  aliases: z.array(packageName).optional(),
  category: z.string().trim().min(1),
  defaultSeverity: z.literal("warning"),
  guidance: z.string().trim().min(1),
  source: z.url({ protocol: /^https$/ }),
  checkedAt: z.iso.date(),
});

export type ThirdPartyPackage = z.infer<typeof serviceSchema>;

const catalogueSchema = z
  .strictObject({
    packages: z.array(serviceSchema).min(1),
  })
  .superRefine(({ packages }, ctx) => {
    const services = new Set<string>();
    const names = new Set<string>();
    for (const entry of packages) {
      const key = entry.service.toLowerCase();
      if (services.has(key))
        ctx.addIssue({ code: "custom", message: `duplicate service ${entry.service}` });
      services.add(key);
      for (const name of [entry.name, ...(entry.aliases ?? [])]) {
        if (names.has(name)) ctx.addIssue({ code: "custom", message: `duplicate package ${name}` });
        names.add(name);
      }
    }
  });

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
