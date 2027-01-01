import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import results from "../docs/spikes/public-apps-0.7.json" with { type: "json" };
import apps from "../scripts/benchmark/apps.json" with { type: "json" };
import { eligible, migrationSkipped, report } from "../scripts/benchmark/report.mjs";

it("recomputes the published totals offline against the ten 0.6 pins", () => {
  const previous = readFileSync(
    new URL("../docs/spikes/public-apps-0.6.md", import.meta.url),
    "utf8",
  );
  const dir = mkdtempSync(join(tmpdir(), "epsylon-report-"));
  try {
    expect(new Set(apps.map((app) => app.repo)).size).toBe(10);
    for (const app of apps) {
      expect(app.sha).toMatch(/^[a-f0-9]{40}$/);
      const prefix = app.sha.slice(0, 12);
      expect(previous).toContain(`https://github.com/${app.repo}/tree/${prefix})`);
      const row = results.rows.find((row) => row.repo === app.repo);
      for (const mode of ["original", "configured"]) {
        const { counted, ...run } = row[mode];
        expect(eligible(app, run)).toBe(counted);
        writeFileSync(join(dir, `${prefix}-${mode}.json`), JSON.stringify(run));
      }
      if (app.risk) {
        const plan = { data: { migrationRisks: [{ kind: app.risk }] } };
        writeFileSync(join(dir, `${prefix}-original.plan.json`), JSON.stringify(plan));
      }
    }
    expect(report(dir)).toEqual(results);
    expect(results).toMatchObject({
      total: 10,
      baseline: 2,
      original: 0,
      configured: 7,
      goal: 6,
      goalMet: true,
    });
    const guarded = apps.find((app) => app.risk === "conditional");
    writeFileSync(join(dir, `${guarded.sha.slice(0, 12)}-original.plan.json`), "{}");
    expect(() => report(dir)).toThrow("Missing migration guard");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("counts images separately from check warnings and HTTP readiness, never bypassed migrations", () => {
  const chatbot = results.rows.find((row) => row.repo === "vercel/chatbot");
  const run = { ...chatbot.configured, check: 1, startup: 500 };
  expect(eligible(chatbot, run)).toBe(true);
  for (const change of [
    { init: 1 },
    { plan: 1 },
    { check: null },
    { build: null },
    { build: 1 },
    { mode: "original" },
    { skippedMigration: migrationSkipped("POSTGRES_URL not defined, skipping migrations") },
    { skippedMigration: migrationSkipped("Skipping database check.") },
    { risks: ["build"] },
    { migration: null },
    { migration: ["prisma", "db", "push"] },
  ])
    expect(eligible(chatbot, { ...run, ...change })).toBe(false);
  const blocked = results.rows.find((row) => row.migration === "blocked");
  expect(eligible(blocked, run)).toBe(false);
});

it("limits conditional job evidence to the exact pin, command and completed migration path", () => {
  const app = apps.find((a) => a.repo === "vercel/chatbot");
  const run = {
    mode: "configured",
    conditional: true,
    init: 0,
    plan: 0,
    check: 1,
    build: 0,
    risks: [],
    skippedMigration: false,
    migration: ["./node_modules/.bin/tsx", "lib/db/migrate.ts"],
  };
  expect(eligible(app, run)).toBe(true);
  expect(eligible({ ...app, sha: "different" }, run)).toBe(false);
  expect(eligible(app, { ...run, skippedMigration: true })).toBe(false);
  expect(eligible(app, { ...run, migration: ["./node_modules/.bin/tsx", "other.ts"] })).toBe(false);
  expect(eligible(app, { ...run, conditional: false })).toBe(false);
});
