import { expect, it } from "vitest";
import current from "../docs/spikes/postgres-0.9.json" with { type: "json" };
import results from "../docs/spikes/public-apps-0.8.json" with { type: "json" };
import apps from "../scripts/benchmark/apps.json" with { type: "json" };
import { compare } from "../scripts/benchmark/compare.mjs";
import { reviewedLock } from "../scripts/benchmark/configure.mjs";
import { eligible } from "../scripts/benchmark/report.mjs";

// Reconstruct the two sanitized inputs without executing an app or connecting to Docker.
function inputs() {
  const { rows } = structuredClone(results);
  return [
    {
      rows: rows.map(({ repo, sha, original, configured }) => ({
        repo,
        sha,
        original,
        configured,
      })),
    },
    { rows: rows.map(({ repo, sha, database }) => ({ repo, sha, ...database })) },
    results.cliRevision,
  ];
}

it("recomputes the 0.8 scores against the same ten pins as 0.7", () => {
  const report = compare(...inputs());
  expect(report).toEqual(results);
  expect(report.observed).toMatchObject({
    initialized: 10,
    original: 0,
    configured: 8,
    http: 7,
    redirects: 2,
    offline200: 4,
    offline3xx: 1,
    postgres: 4,
  });
  expect(report.rows.filter((r) => r.configured.automatic?.length).map((r) => r.repo)).toEqual([
    "nextjs/saas-starter",
    "prisma/nextjs-prisma-postgres-demo",
  ]);
  const serialized = JSON.stringify(report);
  expect(serialized).not.toMatch(
    /postgres(?:ql)?:\/\/|mysql:\/\/|pk_test_|\/tmp\/|previewId|BEGIN .*PRIVATE KEY/,
  );
});

it("rejects altered or duplicate pins and excludes edits from the untouched pass", () => {
  const args = inputs();
  args[1].rows[0].sha = "0".repeat(40);
  expect(() => compare(...args)).toThrow(/pin/);
  const duplicate = inputs();
  duplicate[0].rows[1] = duplicate[0].rows[0];
  expect(() => compare(...duplicate)).toThrow(/pin/);
  const run = { ...results.rows[0].configured, mode: "original", adjustments: [] };
  expect(eligible(apps[0], { ...run, automatic: [] })).toBe(true);
  expect(eligible(apps[0], run)).toBe(false);
  expect(eligible(apps[0], { ...run, automatic: [], adjustments: ["manual edit"] })).toBe(false);
});

it("counts each app once and requires the expected redirect destination", () => {
  const args = inputs();
  const chatbot = args[0].rows.find((r) => r.repo === "vercel/chatbot");
  chatbot.configured.guestRedirect = false;
  const report = compare(...args);
  expect(report.observed.http).toBe(results.observed.http - 1);
  expect(report.observed.redirects).toBe(results.observed.redirects - 1);
  expect(report.observed.offline3xx).toBe(results.observed.offline3xx);
  const row = report.rows.find((r) => r.repo === "spliit-app/spliit");
  expect(row.configured.startup).toBe(200);
  expect(row.http).toBe("postgres");
});

it.each([
  { data: false },
  { operation: "other_table" },
  { cleanup: false },
  { migrations: 0 },
  { redirectOK: false },
  { status: 500 },
  { root: 500 },
])("rejects a claimed PostgreSQL pass without supporting evidence %o", (patch) => {
  const args = inputs();
  const db = args[1].rows.find((row) => row.postgres?.verified).postgres;
  Object.assign(db, patch);
  expect(() => compare(...args)).toThrow(/PostgreSQL evidence/);
});

it("scores the six reviewed database profiles and rejects a missing guest control", () => {
  const [images] = inputs();
  const db = structuredClone(current);
  const revision = "a".repeat(40);
  expect(compare(images, db, revision).observed.postgres).toBe(6);
  const guest = db.rows.find((row) => row.repo === "vercel/chatbot");
  guest.offline.guestRedirect = false;
  expect(() => compare(images, db, revision)).toThrow(/PostgreSQL evidence/);
  guest.offline.guestRedirect = true;
  guest.postgres.root = 200;
  expect(() => compare(images, db, revision)).toThrow(/PostgreSQL evidence/);
});

it("rejects an unreviewed lock before running the build matrix", () => {
  expect(() => reviewedLock(new URL("../package.json", import.meta.url))).toThrow(
    /ixartz npm lock/,
  );
});
