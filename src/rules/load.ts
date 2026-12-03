import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, YAMLParseError } from "yaml";
import { RULE_CATALOGUE, type RuleDefinition, ruleDefinitionSchema } from "./schema.js";

/** JSON-free code for a bundled rule directory that failed validation. */
export const RULES_INVALID = "RULES_INVALID";

export class RulesLoadError extends Error {
  readonly code = RULES_INVALID;

  constructor(message: string) {
    super(message);
    this.name = "RulesLoadError";
  }
}

/**
 * Package-root `rules/` directory. Walks up from the calling module so the same
 * path works under `tsx` (`src/rules`) and under `npx` (`dist/rules`).
 */
export function bundledRulesDirectory(moduleUrl: string = import.meta.url): string {
  return join(packageRoot(moduleUrl), "rules");
}

/** Load and validate every bundled `rules/*.yaml` file. Catalogue order. */
export function loadBundledRules(moduleUrl: string = import.meta.url): readonly RuleDefinition[] {
  return loadRules(bundledRulesDirectory(moduleUrl));
}

/** Load `*.yaml` from one directory. Subdirectories such as `catalog/` are skipped. */
export function loadRules(directory: string): readonly RuleDefinition[] {
  if (!existsSync(directory)) {
    throw new RulesLoadError(`rules directory not found: ${directory}`);
  }

  const byId = new Map<string, RuleDefinition>();
  for (const name of yamlFileNames(directory)) {
    const rule = parseRuleFile(join(directory, name));
    const previous = byId.get(rule.id);
    if (previous !== undefined) {
      throw new RulesLoadError(`duplicate rule id ${rule.id} in ${name}`);
    }
    const expected = RULE_CATALOGUE.find((entry) => entry.id === rule.id);
    if (expected === undefined) {
      throw new RulesLoadError(`${name}: unknown rule id ${rule.id}`);
    }
    if (rule.severity !== expected.severity) {
      throw new RulesLoadError(`${name}: severity must be ${expected.severity}`);
    }
    if (rule.evidence !== expected.evidence) {
      throw new RulesLoadError(`${name}: evidence must be ${expected.evidence}`);
    }
    byId.set(rule.id, rule);
  }

  const rules: RuleDefinition[] = [];
  for (const entry of RULE_CATALOGUE) {
    const rule = byId.get(entry.id);
    if (rule === undefined) {
      throw new RulesLoadError(`missing rule id ${entry.id}`);
    }
    rules.push(rule);
  }
  return rules;
}

function packageRoot(moduleUrl: string): string {
  let dir = dirname(fileURLToPath(moduleUrl));
  for (let depth = 0; depth < 8; depth += 1) {
    const packageJson = join(dir, "package.json");
    if (existsSync(packageJson)) {
      const parsed = JSON.parse(readFileSync(packageJson, "utf8")) as { name?: unknown };
      if (parsed.name === "epsylon") {
        return dir;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  throw new RulesLoadError("epsylon package root not found");
}

function yamlFileNames(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true, encoding: "utf8" })
    .filter(
      (entry) => entry.isFile() && (entry.name.endsWith(".yaml") || entry.name.endsWith(".yml")),
    )
    .map((entry) => entry.name)
    .sort();
}

function parseRuleFile(filePath: string): RuleDefinition {
  const name = filePath.slice(filePath.lastIndexOf("/") + 1);
  let value: unknown;
  try {
    value = parse(readFileSync(filePath, "utf8"), { uniqueKeys: true });
  } catch (error) {
    if (error instanceof YAMLParseError) {
      throw new RulesLoadError(`${name}: ${error.message}`);
    }
    throw error;
  }
  const parsed = ruleDefinitionSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.join(".") ?? "";
    const message = issue?.message ?? "invalid rule";
    throw new RulesLoadError(`${name}: ${path} ${message}`.replace(":  ", ": "));
  }
  return parsed.data;
}
