import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import approvals from "../../docs/spikes/assisted-0.9.1.json" with { type: "json" };
import baseline from "../../docs/spikes/public-apps-0.9.json" with { type: "json" };
import apps from "./apps.json" with { type: "json" };
import { automatic } from "./automatic.mjs";
import { compare } from "./compare.mjs";
import { expanded } from "./expanded.mjs";
import { scoreImage } from "./matrix.mjs";
import { migrationSkipped } from "./report.mjs";

const imageProfiles = {
  original: "controls",
  assisted: "assisted",
  automatic: "auto",
  configured: "controls",
};
const modes = Object.keys(imageProfiles);
const profiles = [...new Set(Object.values(imageProfiles)), "pg"];

// Values supplied by the harness are synthetic. Detect the random 24-byte
// inputs as well as common credential formats without printing a match.
export function checkDisclosure(text) {
  if (
    /(?<![a-f0-9])[a-f0-9]{48}(?![a-f0-9])|\b(?:postgresql|postgres|mysql|https?):\/\/[^\s/@:]+:[^\s/@]+@|\bBearer\s+[\w.-]{12,}|-----BEGIN (?:OPENSSH |RSA |EC )?PRIVATE KEY-----/i.test(
      text,
    )
  )
    throw Error("Possible credential in benchmark output. Inspect privately.");
}

function status(run) {
  if (run.counted) return "built";
  return run.build === null ? "blocked" : "failed";
}

function control(app, mode, run, reference) {
  const counted = scoreImage(app, mode, run, reference.initial);
  if (
    run.source !== reference.source ||
    !isDeepStrictEqual(run.risks, reference.risks) ||
    !isDeepStrictEqual(run.migration, reference.migration) ||
    !isDeepStrictEqual(run.adjustments, reference.adjustments) ||
    !isDeepStrictEqual(run.automatic, reference.automatic)
  )
    throw Error(`Control changed for ${app.repo}`);
  return { ...run, counted };
}

function response(value) {
  if (
    value === null ||
    value === "failed" ||
    (Number.isInteger(value) && value >= 100 && value <= 599)
  )
    return value;
  throw Error("Invalid HTTP evidence");
}

function complete(app, run, initial) {
  const automatic = run.mode === "automatic";
  if (
    run.initial !== initial ||
    run.init !== 0 ||
    ![0, 1].includes(run.check) ||
    ![0, 1].includes(run.plan) ||
    ![null, 0, 1].includes(run.build) ||
    (run.build === 0) !== run.counted ||
    (!automatic && (run.build === 0) !== (run.startup !== null))
  )
    return false;
  // Only an explicit refusal can explain an absent Docker result.
  if (automatic && run.build === null)
    return run.error === (app.risk ? "PLAN_INVALID" : "AUTO_CONFIG_UNSAFE");
  return run.skippedMigration === false && (run.plan === 1) === (run.build === null);
}

// Recompute the four scores from raw rows. Never add modes or relay logs,
// configuration, failure messages or arbitrary properties into the release file.
export function assess({ controls, assisted, auto, pg }, cliRevision) {
  const reviewed = expanded(assisted, cliRevision).rows;
  const temporary = automatic(auto, cliRevision).rows;
  if (controls.length !== apps.length || pg.profile !== "postgres")
    throw Error("Incomplete controls");
  const images = apps.map((app, i) => {
    const prior = baseline.rows[i];
    const { repo, sha } = app;
    if (prior.repo !== repo || prior.sha !== sha) throw Error("Changed baseline pin");
    const original = control(app, "original", controls[i].original, prior.original);
    const configured = control(app, "configured", controls[i].configured, prior.configured);
    return { repo, sha, original, configured };
  });
  const comparison = compare({ rows: images }, pg, cliRevision);
  const rows = comparison.rows.map(({ repo, sha, original, configured, database, http }, i) => {
    const prior = baseline.rows[i];
    const runs = { original, assisted: reviewed[i], automatic: temporary[i], configured };
    if (reviewed[i].source !== approvals.rows[i].source)
      throw Error(`Unexpected assisted tree for ${repo}`);
    for (const mode of modes) {
      if (!complete(apps[i], runs[mode], original.initial))
        throw Error(`Incomplete or unsafe ${mode} run for ${repo}`);
    }
    const db = database.postgres;
    if (
      database.failed ||
      !isDeepStrictEqual(database.adjustments, prior.database.adjustments) ||
      (database.blocked ? db !== undefined : db?.verified !== true) ||
      (db &&
        (db.skippedMigration ||
          db.expectedStatus !== db.status ||
          db.expectedMigrations !== db.migrations))
    )
      throw Error(`Incomplete migration or database evidence for ${repo}`);
    const regressions = [];
    for (const mode of ["original", "assisted", "configured"])
      if (prior[mode].counted && !runs[mode].counted) regressions.push(mode);
    if (prior.http && !http) regressions.push("http");
    if (
      (prior.configured.startup !== configured.startup &&
        [200, 307].includes(prior.configured.startup)) ||
      (prior.configured.guestRedirect && configured.guestRedirect !== true)
    )
      regressions.push("offline");
    if (prior.database.postgres?.verified && !db?.verified) regressions.push("postgres");
    const summary = Object.fromEntries(modes.map((mode) => [mode, status(runs[mode])]));
    return {
      repo,
      sha,
      initial: original.initial,
      images: summary,
      checkExit: Object.fromEntries(modes.map((mode) => [mode, runs[mode].check])),
      approvals: reviewed[i].approvals.length,
      assistedSource: reviewed[i].source,
      configuredSource: configured.source,
      temporaryEdit: temporary[i].config?.action ?? null,
      automaticRefusal:
        temporary[i].build === null
          ? temporary[i].plan === 1
            ? "migration"
            : "configuration"
          : null,
      assistedRoot: response(reviewed[i].startup),
      assistedHttp: reviewed[i].http,
      configuredRoot: response(configured.startup),
      guestRedirect: configured.guestRedirect === true,
      http,
      postgres: db
        ? {
            root: db.root,
            path: db.path,
            status: db.status,
            operation: db.operation,
            migrations: db.migrations,
            verified: db.verified,
            cleanup: db.cleanup,
          }
        : { blocked: database.blocked },
      regressions,
    };
  });
  const count = (fn) => rows.filter(fn).length;
  const observed = {
    initialized: rows.length,
    ...Object.fromEntries(modes.map((mode) => [mode, count((r) => r.images[mode] === "built")])),
    http: count((r) => r.http !== null),
    postgres: count((r) => r.postgres.verified),
  };
  if (pg.verified !== observed.postgres) throw Error("Inconsistent PostgreSQL total");
  return {
    protocol: "release-0.9.1",
    cliRevision,
    baselineRevision: baseline.cliRevision,
    total: rows.length,
    targets: { initialized: 10, assisted: 4, configured: 8, http: 7, postgres: 6 },
    stretch: { original: 1, http: 8 },
    exploratory: { automatic: [1, 3] },
    observed,
    rows,
  };
}

export function release(out, revision) {
  const read = (...parts) => JSON.parse(readFileSync(join(out, ...parts), "utf8"));
  const logs = new Set();
  const builders = new Set();
  for (const p of profiles) {
    // The launcher verifies removal in its EXIT trap. Only mark after exit 0.
    readFileSync(join(out, `${p}.clean`));
    const launcher = readFileSync(join(out, `${p}.log`), "utf8");
    checkDisclosure(launcher);
    const ids = launcher.match(/^epsylon-bench-[a-z0-9]+$/gm);
    if (ids?.length !== 1 || builders.has(ids[0]) || launcher.includes("Could not verify cleanup"))
      throw Error("Missing isolated builder or cleanup evidence");
    builders.add(ids[0]);
    for (const file of readdirSync(join(out, p))) {
      const contents = readFileSync(join(out, p, file), "utf8");
      checkDisclosure(contents);
      if (file.endsWith(".log")) {
        if (!contents.trim() || migrationSkipped(contents))
          throw Error("Empty build log or skipped migration");
        logs.add(join(p, file));
      }
    }
  }
  const keys = apps.map(({ sha }) => sha.slice(0, 12));
  const result = assess(
    {
      controls: keys.map((k) => ({
        original: read("controls", `${k}-original.json`),
        configured: read("controls", `${k}-configured.json`),
      })),
      assisted: keys.map((k) => read("assisted", `${k}.json`)),
      auto: keys.map((k) => read("auto", `${k}.json`)),
      pg: read("pg", "postgres.json"),
    },
    revision,
  );
  function requireLog(profile, name) {
    if (!logs.has(join(profile, name))) throw Error("Missing build log");
  }
  for (const [i, key] of keys.entries()) {
    const { images, postgres } = result.rows[i];
    for (const mode of modes) {
      if (images[mode] === "blocked") continue;
      const suffix = mode === "automatic" ? "" : `-${mode}`;
      requireLog(imageProfiles[mode], `${key}${suffix}.log`);
    }
    if (postgres.verified) {
      requireLog("pg", `${key}-postgres.log`);
      requireLog("pg", `${key}-postgres-migrate.log`);
    }
  }
  return {
    ...result,
    checks: {
      isolatedBuilders: builders.size,
      cleanProfiles: profiles,
      credentialScan: "passed",
      unchangedOriginals: true,
      skippedMigrations: 0,
    },
  };
}

if (import.meta.main) {
  const [out, revision] = process.argv.slice(2);
  process.stdout.write(`${JSON.stringify(release(out, revision), null, 2)}\n`);
}
