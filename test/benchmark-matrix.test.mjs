import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import results from "../docs/spikes/public-apps-0.9.json" with { type: "json" };
import apps from "../scripts/benchmark/apps.json" with { type: "json" };
import { assist, proposal, snapshot } from "../scripts/benchmark/assisted.mjs";
import { matrix } from "../scripts/benchmark/matrix.mjs";

function replay(edit = () => {}) {
  const rows = structuredClone(results.rows);
  edit(rows);
  const connected = { rows: rows.map(({ repo, sha, database }) => ({ repo, sha, ...database })) };
  return matrix(rows, connected, results.cliRevision);
}

it("recomputes independent build and response counts for the ten reviewed pins", () => {
  expect(replay()).toEqual(results);
  expect(results.total).toBe(10);
  expect(results.observed.noOp).toBe(4);
  expect(
    results.rows
      .filter((row) => row.noOp)
      .every((row) => row.assisted.initial === row.assisted.source),
  ).toBe(true);
  expect(results.observed.http).toBe(results.rows.filter((row) => row.http).length);
  expect(results.observed.redirects).toBe(2);
  expect(JSON.stringify(results)).not.toMatch(
    /postgres(?:ql)?:\/\/|mysql:\/\/|pk_test_|\/tmp\/|BEGIN .*PRIVATE KEY/,
  );
});

it("rejects manual edits, stale approvals and missing source evidence", () => {
  for (const change of [
    (row) => {
      row.original.source = "a".repeat(64);
    },
    (row) => {
      row.assisted.approvals[0].applied = "b".repeat(64);
    },
    (row) => {
      row.assisted.source = row.original.initial;
    },
    (row) => {
      row.assisted.adjustments.push("manual");
    },
    (row) => {
      delete row.assisted.approvals;
    },
    (row) => {
      delete row.configured.initial;
    },
    (row) => {
      row.sha = "0".repeat(40);
    },
  ])
    expect(() => replay((rows) => change(rows[0]))).toThrow();
});

it("rejects a second file edit even when the CLI reports the reviewed diff", () => {
  const root = mkdtempSync(join(tmpdir(), "epsylon-matrix-"));
  try {
    const app = apps[0];
    const preview = { ...proposal(app.repo), previewId: "a".repeat(64) };
    const fix = (...args) => {
      if (!args.length) return { ...preview, action: "preview" };
      writeFileSync(join(root, preview.file), "edit");
      writeFileSync(join(root, "epsylon.yaml"), "unreviewed");
      return { ...preview, action: "applied" };
    };
    expect(() => assist(app, root, root, fix, snapshot(root, root))).toThrow(/source edits/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("does not grant credit for a skipped migration, missing guard or unsupported runner", () => {
  const report = replay((rows) => {
    for (const row of rows) row.assisted.skippedMigration = true;
  });
  expect(report.observed.assisted).toBe(0);
  expect(() =>
    replay((rows) => {
      rows[1].assisted.risks = [];
    }),
  ).toThrow(/guard/);
  expect(() =>
    replay((rows) => {
      rows[0].assisted.mode = "next-start";
    }),
  ).toThrow();
});

it("requires both the reviewed migration history and an application database operation", () => {
  for (const change of [
    (db) => {
      delete db.postgres.data;
    },
    (db) => {
      delete db.steps.migrationBuild;
    },
    (db) => {
      db.postgres.skippedMigration = true;
    },
    (db) => {
      db.postgres.migrations = 0;
    },
    (db) => {
      db.postgres.operation = "unrelated";
    },
    (db) => {
      delete db.postgres.redirectOK;
    },
  ])
    expect(() => replay((rows) => change(rows[0].database))).toThrow(/PostgreSQL/);
});
