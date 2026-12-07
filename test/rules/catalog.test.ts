import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadThirdPartyCatalogue } from "../../src/rules/catalog.js";
import { RulesLoadError } from "../../src/rules/index.js";

function rulesDirWithCatalogue(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "epsylon-catalogue-"));
  mkdirSync(join(dir, "catalog"));
  writeFileSync(join(dir, "catalog", "third-party-saas.yaml"), content, "utf8");
  return dir;
}

describe("loadThirdPartyCatalogue", () => {
  it("loads the bundled catalogue", () => {
    const packages = loadThirdPartyCatalogue();
    expect(packages.length).toBeGreaterThan(0);
    expect(packages.map((entry) => entry.name)).toContain("@vercel/analytics");
  });

  it("rejects YAML that does not parse", () => {
    const dir = rulesDirWithCatalogue("packages: [\n");
    expect(() => loadThirdPartyCatalogue(dir)).toThrow(RulesLoadError);
    expect(() => loadThirdPartyCatalogue(dir)).toThrow(/^RULES_INVALID: /);
  });

  it("rejects duplicate keys", () => {
    const dir = rulesDirWithCatalogue("packages: []\npackages: []\n");
    expect(() => loadThirdPartyCatalogue(dir)).toThrow(RulesLoadError);
  });

  it("rejects an entry that does not match the schema", () => {
    const dir = rulesDirWithCatalogue(
      'packages:\n  - name: "@acme/tracker"\n    category: analytics\n    defaultSeverity: fatal\n',
    );
    expect(() => loadThirdPartyCatalogue(dir)).toThrow(/^third-party catalogue: /);
  });

  it("rethrows a missing catalogue file as is", () => {
    const dir = mkdtempSync(join(tmpdir(), "epsylon-catalogue-"));
    expect(() => loadThirdPartyCatalogue(dir)).toThrow(/ENOENT/);
  });
});
