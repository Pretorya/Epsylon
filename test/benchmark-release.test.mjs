import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import assisted from "../docs/spikes/assisted-0.9.1.json" with { type: "json" };
import automatic from "../docs/spikes/automatic-0.9.1.json" with { type: "json" };
import pg from "../docs/spikes/postgres-0.9.json" with { type: "json" };
import assessment from "../docs/spikes/public-apps-0.9.1.json" with { type: "json" };
import baseline from "../docs/spikes/public-apps-0.9.json" with { type: "json" };
import { assess, checkDisclosure, release } from "../scripts/benchmark/release.mjs";

const inputs = { controls: baseline.rows, assisted: assisted.rows, auto: automatic.rows, pg };
const revision = automatic.cliRevision;
function replay(change = () => {}) {
  const data = structuredClone(inputs);
  change(data);
  return assess(data, revision);
}

it("keeps the published per-pin outcomes consistent with the independent controls", () => {
  const expected = replay();
  expect(assessment.observed).toEqual(expected.observed);
  expect(assessment.baselineRevision).toBe(baseline.cliRevision);
  expect(assessment.checks).toMatchObject({
    isolatedBuilders: 4,
    unchangedOriginals: true,
    skippedMigrations: 0,
    credentialScan: "passed",
  });
  checkDisclosure(JSON.stringify(assessment));
  // The earlier assisted fixture had different check exits on Prisma Demo and Umami.
  const outcomes = ({ checkExit: _, ...row }) => row;
  expect(assessment.rows.map(outcomes)).toEqual(expected.rows.map(outcomes));
});

it("scores overlapping modes separately and credits one HTTP result per pin", () => {
  const result = replay();
  expect(result.observed).toEqual({
    initialized: 10,
    original: 0,
    assisted: 3,
    automatic: 1,
    configured: 8,
    http: 7,
    postgres: 6,
  });
  expect(result.rows.flatMap((r) => r.regressions)).toEqual([]);
  expect(result.rows[7]).toMatchObject({
    images: { original: "failed", automatic: "built", assisted: "built", configured: "built" },
    http: "offline",
  });
  expect(result.rows[1]).toMatchObject({ assistedRoot: 307, assistedHttp: true, http: "postgres" });
  expect(result.rows[4]).toMatchObject({ configuredRoot: 500, http: null });
  expect(result.rows[8].automaticRefusal).toBe("configuration");
  expect(result.rows[1].automaticRefusal).toBe("migration");
});

it("recomputes regressions and omits arbitrary raw data", () => {
  const result = replay(({ controls, pg }) => {
    controls[7].configured.startup = 500;
    controls[7].configured.notes = "private-text";
    pg.rows[0].postgres.errors.push("private-text");
  });
  expect(result.observed.http).toBe(6);
  expect(result.rows[7].regressions).toEqual(["http", "offline"]);
  expect(JSON.stringify(result)).not.toContain("private-text");
});

it("rejects incomplete runs, altered inputs, skipped migrations and unverifiable reads", () => {
  for (const change of [
    (d) => d.controls.pop(),
    (d) => d.auto.reverse(),
    (d) => Object.assign(d.controls[3].configured, { source: "0".repeat(64) }),
    (d) => d.controls[0].original.adjustments.push("manual"),
    (d) => Object.assign(d.controls[0].original, { build: null }),
    (d) => Object.assign(d.controls[1].original, { risks: [] }),
    (d) => Object.assign(d.controls[1].configured, { migration: null }),
    (d) => d.assisted[1].approvals.pop(),
    (d) => Object.assign(d.assisted[0], { skippedMigration: true }),
    (d) => Object.assign(d.auto[7], { clean: false }),
    (d) => Object.assign(d.auto[9], { error: "UNEXPECTED" }),
    (d) => d.pg.rows[1].adjustments.push("manual"),
    (d) => Object.assign(d.pg.rows[1].postgres, { data: false }),
    (d) => Object.assign(d.pg.rows[1].postgres, { cleanup: false }),
    (d) => Object.assign(d.pg.rows[1].postgres, { redirectOK: false }),
    (d) => Object.assign(d.pg.rows[1].postgres, { migrations: 0 }),
    (d) => Object.assign(d.pg, { verified: 7 }),
  ])
    expect(() => replay(change)).toThrow();
});

it("checks private output without echoing matches or flagging source digests", () => {
  checkDisclosure(JSON.stringify(replay()));
  for (const value of [
    `key_${"b".repeat(48)}`,
    `Bearer ${"x".repeat(18)}`,
    "postgresql://user:example@localhost/db",
    "-----BEGIN PRIVATE KEY-----",
  ]) {
    expect(() => checkDisclosure(value)).toThrow(
      /^Possible credential in benchmark output\. Inspect privately\.$/,
    );
  }
});

it("requires successful launcher exits and scans all recorded builds before publishing", () => {
  const dir = mkdtempSync(join(tmpdir(), "epsylon-release-"));
  const write = (profile, file, value) =>
    writeFileSync(
      join(dir, profile, file),
      typeof value === "string" ? value : JSON.stringify(value),
    );
  try {
    for (const profile of ["controls", "assisted", "auto", "pg"]) {
      mkdirSync(join(dir, profile));
      writeFileSync(join(dir, `${profile}.clean`), "");
      writeFileSync(join(dir, `${profile}.log`), `epsylon-bench-${profile}\n`);
    }
    write("pg", "postgres.json", pg);
    for (const [i, row] of baseline.rows.entries()) {
      const key = row.sha.slice(0, 12);
      for (const [profile, file, log, run] of [
        ["controls", `${key}-original`, `${key}-original`, row.original],
        ["controls", `${key}-configured`, `${key}-configured`, row.configured],
        ["assisted", key, `${key}-assisted`, assisted.rows[i]],
        ["auto", key, key, automatic.rows[i]],
      ]) {
        write(profile, `${file}.json`, run);
        if (run.build !== null) write(profile, `${log}.log`, "build");
      }
      if (pg.rows[i].postgres?.verified) {
        write("pg", `${key}-postgres.log`, "build");
        write("pg", `${key}-postgres-migrate.log`, "migrator");
      }
    }
    expect(release(dir, revision)).toMatchObject(replay());
    writeFileSync(join(dir, "pg.log"), "epsylon-bench-auto\n");
    expect(() => release(dir, revision)).toThrow(/isolated builder/);
    writeFileSync(join(dir, "pg.log"), "epsylon-bench-pg\n");
    write("pg", "extra.log", "a".repeat(48));
    expect(() => release(dir, revision)).toThrow(/credential/);
    write("pg", "extra.log", "Skipping migrations");
    expect(() => release(dir, revision)).toThrow(/skipped migration/);
    write("pg", "extra.log", "done");
    rmSync(join(dir, "auto", `${automatic.rows[7].sha.slice(0, 12)}.log`));
    expect(() => release(dir, revision)).toThrow(/Missing build log/);
    rmSync(join(dir, "controls.clean"));
    expect(() => release(dir, revision)).toThrow(/controls.clean/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
