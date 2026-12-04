import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  bundledRulesDirectory,
  loadBundledRules,
  loadRules,
  RULE_IDS,
  RulesLoadError,
} from "../../src/rules/index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("bundled rules", () => {
  it("ships rules in the npm package", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { files: string[] };
    expect(pkg.files).toContain("rules");
  });

  it("resolves rules/ from the source module and from a dist module", () => {
    expect(bundledRulesDirectory()).toBe(join(root, "rules"));
    const distModule = pathToFileURL(join(root, "dist", "rules", "load.js")).href;
    expect(bundledRulesDirectory(distModule)).toBe(join(root, "rules"));
  });

  it("loads the ADR-0006 catalogue from the repo", () => {
    const rules = loadBundledRules();
    expect(rules.map((rule) => rule.id)).toEqual([...RULE_IDS]);
    expect(rules).toHaveLength(9);
    const region = rules.find((rule) => rule.id === "hosting-region-eu");
    expect(region).toMatchObject({
      severity: "error",
      evidence: "declared",
      evaluator: "hostingRegionEu",
    });
    expect(region?.description.length).toBeGreaterThan(0);
    expect(region?.remediation.length).toBeGreaterThan(0);
  });

  it("fails when the package root cannot be found", () => {
    const dir = mkdtempSync(join(tmpdir(), "epsylon-rules-"));
    const moduleUrl = pathToFileURL(join(dir, "load.js")).href;
    expect(() => bundledRulesDirectory(moduleUrl)).toThrow(RulesLoadError);
  });
});

describe("loadRules", () => {
  it("rejects a directory that is missing a catalogue id", () => {
    const dir = mkdtempSync(join(tmpdir(), "epsylon-rules-"));
    writeFileSync(
      join(dir, "hosting-region-eu.yaml"),
      readFileSync(join(root, "rules/hosting-region-eu.yaml")),
    );
    expect(() => loadRules(dir)).toThrow(/missing rule id secrets-not-in-repo/);
  });

  it("rejects an unknown id, a bad severity, and a duplicate", () => {
    const unknown = mkdtempSync(join(tmpdir(), "epsylon-rules-"));
    writeFileSync(
      join(unknown, "custom.yaml"),
      "id: custom-rule\nseverity: error\ndescription: x\nremediation: y\nevaluator: customRule\nevidence: static\n",
    );
    expect(() => loadRules(unknown)).toThrow(/custom.yaml/);

    const drifted = copyCatalogue();
    writeFileSync(
      join(drifted, "hosting-region-eu.yaml"),
      readFileSync(join(root, "rules/hosting-region-eu.yaml"), "utf8").replace(
        "severity: error",
        "severity: warning",
      ),
    );
    expect(() => loadRules(drifted)).toThrow(/severity must be error/);

    const duplicated = copyCatalogue();
    writeFileSync(
      join(duplicated, "again.yaml"),
      readFileSync(join(duplicated, "hosting-region-eu.yaml")),
    );
    expect(() => loadRules(duplicated)).toThrow(/duplicate rule id hosting-region-eu/);
  });

  it("does not treat the third-party catalogue as a rule", () => {
    const rules = loadBundledRules();
    expect(rules.some((rule) => rule.id === "third-party-data-eu")).toBe(true);
    expect(rules).toHaveLength(RULE_IDS.length);
  });
});

function copyCatalogue(): string {
  const dir = mkdtempSync(join(tmpdir(), "epsylon-rules-"));
  mkdirSync(dir, { recursive: true });
  for (const name of [
    "secrets-not-in-repo.yaml",
    "tls-public-entrypoints.yaml",
    "database-not-public.yaml",
    "data-volumes-identified.yaml",
    "encryption-at-rest.yaml",
    "backups-eu.yaml",
    "hosting-region-eu.yaml",
    "log-retention-bounded.yaml",
    "third-party-data-eu.yaml",
  ]) {
    writeFileSync(join(dir, name), readFileSync(join(root, "rules", name)));
  }
  return dir;
}
