// Join only the two sanitized runner summaries. Raw logs and CLI output stay private.
import { readFileSync } from "node:fs";
import previous from "../../docs/spikes/public-apps-0.7.json" with { type: "json" };
import archived from "../../docs/spikes/public-apps-0.8.json" with { type: "json" };
import apps from "./apps.json" with { type: "json" };
import { expectedRoots, offlineMatches, review, review08 } from "./postgres.mjs";
import { eligible } from "./report.mjs";

function pinned(rows, app) {
  const matches = rows.filter((row) => row.repo === app.repo);
  if (rows.length !== apps.length || matches.length !== 1 || matches[0].sha !== app.sha)
    throw Error(`Missing, duplicate or changed pin: ${app.repo}`);
  return matches[0];
}

function verified(profile, { steps, postgres: db, offline }) {
  return !!(
    !profile.blocked &&
    offlineMatches(profile, offline) &&
    steps?.init === 0 &&
    steps.plan === 0 &&
    [0, 1].includes(steps.check) &&
    steps.build === 0 &&
    steps.migrationBuild === 0 &&
    db?.verified === true &&
    !db.failed &&
    db.ready === true &&
    db.cleanup === true &&
    db.data === true &&
    db.operation === (profile.table ?? "readiness") &&
    db.migrations === profile.count &&
    db.path === profile.path &&
    db.status === profile.status &&
    db.redirectOK === true &&
    db.expectedRedirect === (profile.redirect ?? null) &&
    expectedRoots(profile).includes(db.root)
  );
}

function count(rows, predicate) {
  return rows.filter(predicate).length;
}

export function compare(offline, connected, cliRevision) {
  if (!/^[a-f0-9]{40}$/.test(cliRevision)) throw Error("Provide the full CLI commit");
  const rows = apps.map((app) => {
    const { repo, sha } = app;
    const baseline = pinned(previous.rows, app);
    const { original, configured } = pinned(offline.rows, app);
    const { repo: _repo, sha: _sha, ...database } = pinned(connected.rows, app);
    for (const [mode, run] of Object.entries({ original, configured })) {
      if (run.mode !== mode || run.counted !== eligible(app, run))
        throw Error(`Invalid image evidence for ${repo}`);
    }
    const profile = cliRevision === archived.cliRevision ? review08(app) : review(app);
    const databaseOK = verified(profile, database);
    if (
      databaseOK !== (database.postgres?.verified === true) ||
      database.blocked !== profile.blocked
    )
      throw Error(`Invalid PostgreSQL evidence for ${repo}`);
    // One result per pin. Keep the offline control even when a connected run passes.
    const guest = repo === "vercel/chatbot";
    const expectedRoot = guest ? [307] : profile.redirect ? [200, 307] : [200];
    const expectedRedirect = guest ? "/api/auth/guest" : (profile.redirect ?? null);
    const offlineOK =
      configured.counted &&
      (guest
        ? configured.startup === 307 && configured.guestRedirect === true
        : !profile.redirect && configured.startup === 200);
    const http = databaseOK ? "postgres" : offlineOK ? "offline" : null;
    return {
      repo,
      sha,
      expectedRoot,
      expectedRedirect,
      previous: {
        original: baseline.original.counted,
        configured: baseline.configured.counted,
        startup: baseline.configured.startup,
      },
      original,
      configured,
      database,
      http,
    };
  });
  const targets = { initialized: 10, original: 3, configured: 8, http: 6, postgres: 4 };
  const observed = {
    initialized: count(rows, (r) => r.original.init === 0 && r.configured.init === 0),
    original: count(rows, (r) => r.original.counted),
    configured: count(rows, (r) => r.configured.counted),
    offline200: count(rows, (r) => r.configured.counted && r.configured.startup === 200),
    offline3xx: count(
      rows,
      (r) => r.configured.counted && r.configured.startup >= 300 && r.configured.startup < 400,
    ),
    http: count(rows, (r) => r.http),
    redirects: count(rows, (r) => r.http && r.expectedRedirect),
    postgres: count(rows, (r) => r.http === "postgres"),
  };
  return { schemaVersion: 1, cliRevision, total: rows.length, targets, observed, rows };
}

if (import.meta.main) {
  const [images, db, revision] = process.argv.slice(2);
  const read = (path) => JSON.parse(readFileSync(path, "utf8"));
  process.stdout.write(`${JSON.stringify(compare(read(images), read(db), revision), null, 2)}\n`);
}
