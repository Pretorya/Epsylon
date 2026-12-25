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
    expect(packages.map((entry) => entry.name)).toContain("@vercel/analytics");
    expect(packages.map((entry) => entry.category)).toEqual(
      expect.arrayContaining([
        "analytics",
        "error tracking",
        "authentication",
        "email",
        "payments",
        "AI",
        "hosted database",
        "hosted cache",
        "support chat",
      ]),
    );
    for (const entry of packages) {
      expect(entry.source).toMatch(/^https:\/\//);
      expect(entry.checkedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(entry.guidance).toBeTruthy();
    }
  });

  it("rejects ambiguous ownership and invalid source metadata", () => {
    const entry = loadThirdPartyCatalogue()[0];
    if (!entry) throw Error("missing service");
    for (const packages of [
      [entry, { ...entry, name: "second-sdk" }],
      [entry, { ...entry, service: "Other", name: "other-sdk", aliases: [entry.name] }],
      [{ ...entry, aliases: ["@example/*"] }],
      [{ ...entry, source: "http://example.org" }],
      [{ ...entry, checkedAt: "2026-02-30" }],
      [{ ...entry, guidance: " " }],
    ]) {
      const directory = rulesDirWithCatalogue(JSON.stringify({ packages }));
      expect(() => loadThirdPartyCatalogue(directory)).toThrow(RulesLoadError);
    }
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
