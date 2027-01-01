import { readFileSync } from "node:fs";
import { join } from "node:path";
import apps from "./apps.json" with { type: "json" };
import { proposal } from "./assisted.mjs";
import { compare } from "./compare.mjs";
import { hasImageEvidence } from "./report.mjs";

const hash = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const modes = ["original", "assisted", "configured"];

// Require a fresh extraction with the same post-init tree in all three modes.
// A reviewed edit changes only the proposed file. The runner checks this on disk.
export function scoreImage(app, mode, run, initial) {
  if (
    !modes.includes(mode) ||
    run?.mode !== mode ||
    !hash(initial) ||
    run.initial !== initial ||
    !hash(run.reviewed) ||
    !hash(run.source) ||
    !Array.isArray(run.approvals) ||
    !Array.isArray(run.adjustments) ||
    !Array.isArray(run.risks)
  )
    throw Error(`Missing source evidence for ${app.repo}`);
  const expected = mode === "assisted" ? proposal(app.repo) : undefined;
  if (run.approvals.length !== (expected ? 1 : 0)) throw Error("Unexpected approval count");
  if (expected) {
    const [approval] = run.approvals;
    if (
      approval?.file !== expected.file ||
      !hash(approval.preview) ||
      approval.applied !== approval.preview ||
      run.reviewed === initial
    )
      throw Error("Stale or ineffective approval");
  } else if (run.reviewed !== initial) throw Error("Unreviewed source change");
  if (
    mode !== "configured" &&
    (run.source !== run.reviewed || run.adjustments.length || run.automatic?.length)
  )
    throw Error("Manual change outside configured mode");
  // Only a reviewed package hook split can remove an original migration blocker.
  if (
    app.risk &&
    mode !== "configured" &&
    expected?.file !== "package.json" &&
    (run.plan !== 1 || !run.risks.length || run.build !== null)
  )
    throw Error("Missing migration guard");
  return hasImageEvidence(app, run);
}

export function matrix(images, connected, cliRevision) {
  const scored = apps.map(({ repo, sha }, index) => {
    const row = images[index];
    if (images.length !== apps.length || row?.repo !== repo || row.sha !== sha)
      throw Error("Missing or changed pin");
    const result = { repo, sha };
    for (const mode of modes) {
      const run = row[mode];
      const counted = scoreImage(apps[index], mode, run, row.original?.initial);
      result[mode] = { ...run, counted };
    }
    return result;
  });
  // Reuse the frozen HTTP contracts, migration counts and application read checks.
  const comparison = compare({ rows: scored }, connected, cliRevision);
  const rows = comparison.rows.map(({ previous: _, ...row }, i) => {
    const assisted = scored[i].assisted;
    const { database } = row;
    if (
      database.postgres?.verified &&
      (database.postgres.expectedMigrations !== database.postgres.migrations ||
        database.postgres.expectedStatus !== database.postgres.status ||
        database.failed ||
        database.postgres.skippedMigration)
    )
      throw Error("Incomplete PostgreSQL evidence");
    return { ...row, assisted, noOp: assisted.approvals.length === 0 };
  });
  const targets = {
    initialized: 10,
    untouched: 1,
    assisted: 4,
    configured: 8,
    http: 8,
    postgres: 6,
  };
  const count = (fn) => rows.filter(fn).length;
  const { original, configured, offline200, offline3xx, http, postgres, redirects } =
    comparison.observed;
  const observed = {
    initialized: count((r) => modes.every((mode) => r[mode].init === 0)),
    untouched: original,
    assisted: count((r) => r.assisted.counted),
    configured,
    noOp: count((r) => r.noOp),
    noOpBuilt: count((r) => r.noOp && r.assisted.counted),
    offline200,
    offline3xx,
    http,
    redirects,
    postgres,
  };
  return { schemaVersion: 2, cliRevision, total: rows.length, targets, observed, rows };
}

if (import.meta.main) {
  const [out, pg, revision] = process.argv.slice(2);
  const read = (path) => JSON.parse(readFileSync(path, "utf8"));
  const images = apps.map(({ repo, sha }) => {
    const row = { repo, sha };
    for (const mode of modes) row[mode] = read(join(out, `${sha.slice(0, 12)}-${mode}.json`));
    return row;
  });
  process.stdout.write(`${JSON.stringify(matrix(images, read(pg), revision), null, 2)}\n`);
}
