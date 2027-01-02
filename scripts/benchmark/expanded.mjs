import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import assistedBaseline from "../../docs/spikes/assisted-0.9.1.json" with { type: "json" };
import baseline from "../../docs/spikes/public-apps-0.9.json" with { type: "json" };
import apps from "./apps.json" with { type: "json" };
import { candidateRepos, reviewedSteps } from "./assisted.mjs";
import { hasImageEvidence } from "./report.mjs";

const fields = new Set([
  "repo",
  "sha",
  "mode",
  "init",
  "plan",
  "check",
  "build",
  "startup",
  "adjustments",
  "risks",
  "migration",
  "skippedMigration",
  "initial",
  "approvals",
  "reviewed",
  "source",
  "guestRedirect",
  "conditional",
  "startupErrors",
  "expectedRoot",
  "counted",
  "http",
]);
const hash = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

function score(app, run, historical, candidate) {
  const { repo, sha } = app;
  if (run?.repo !== repo || run.sha !== sha || historical.repo !== repo || historical.sha !== sha)
    throw Error("Missing or changed pin");
  if (
    Object.keys(run).some((key) => !fields.has(key)) ||
    run.mode !== (candidate ? "candidate" : "assisted") ||
    !isDeepStrictEqual(run.adjustments, []) ||
    run.initial !== historical.original.initial ||
    !Array.isArray(run.risks) ||
    !Array.isArray(run.approvals)
  )
    throw Error(`Unreviewed inputs for ${repo}`);
  const steps = reviewedSteps(repo, true, candidate).filter((step) => step.expected);
  if (steps.length !== run.approvals.length) throw Error("Missing or unexpected approval");
  if (candidate) {
    const prior = assistedBaseline.rows.find((r) => r.repo === repo && r.sha === sha);
    if (!prior || prior.counted || run.approvals[prior.approvals.length]?.before !== prior.reviewed)
      throw Error("Expected the original reviewed tree before additional approvals");
  }
  let source = run.initial;
  const seen = new Set();
  for (const [index, { flags, expected }] of steps.entries()) {
    const approval = run.approvals[index];
    if (
      !hash(approval?.preview) ||
      seen.has(approval.preview) ||
      approval.preview !== approval.applied ||
      approval.before !== source ||
      !hash(approval.after) ||
      source === approval.after ||
      !isDeepStrictEqual(approval, {
        ...expected,
        flags,
        path: posix.join(app.root ?? ".", expected.file),
        before: source,
        after: approval.after,
        preview: approval.preview,
        applied: approval.preview,
      })
    )
      throw Error(`Stale or unexpected approval for ${repo}`);
    seen.add(approval.preview);
    source = approval.after;
  }
  if (source !== run.reviewed || source !== run.source || (steps.length && source === run.initial))
    throw Error("Source changed outside review");
  if (
    app.risk &&
    !steps.some(({ expected }) => expected.file === "package.json") &&
    (run.plan !== 1 ||
      !isDeepStrictEqual(run.risks, historical.assisted.risks) ||
      run.build !== null)
  )
    throw Error("Missing migration guard");

  const guest = repo === "vercel/chatbot";
  const counted =
    steps.length > 0 &&
    run.conditional === (guest ? true : undefined) &&
    hasImageEvidence(app, run, { reviewedWrapper: guest });
  const http =
    counted &&
    historical.expectedRoot.includes(run.startup) &&
    (!guest || (run.startup === 307 && run.guestRedirect === true));
  return { ...run, expectedRoot: historical.expectedRoot, counted, http };
}

// Keep additional approvals separate from the ten-pin score.
function pins(candidate) {
  return candidate ? apps.filter((app) => candidateRepos.includes(app.repo)) : apps;
}

export function expanded(rows, cliRevision, candidate = false) {
  const selected = pins(candidate);
  if (rows.length !== selected.length || !/^[0-9a-f]{40}$/.test(cliRevision))
    throw Error("Incomplete replay");
  const scored = selected.map((app, i) =>
    score(app, rows[i], baseline.rows[apps.indexOf(app)], candidate),
  );
  return {
    protocol: candidate ? "assisted-candidates-0.9.1" : "assisted-0.9.1",
    cliRevision,
    total: scored.length,
    observed: {
      images: scored.filter((r) => r.counted).length,
      offline200: scored.filter((r) => r.http && r.startup === 200).length,
      guestRedirects: scored.filter(
        (r) => r.http && r.repo === "vercel/chatbot" && r.guestRedirect === true,
      ).length,
      noOp: scored.filter((r) => !r.approvals.length).length,
      postgres: "not-run",
    },
    rows: scored,
  };
}

if (import.meta.main) {
  const [out, revision, profile] = process.argv.slice(2);
  if (profile && profile !== "--candidates") throw Error("Unknown profile");
  const candidate = profile === "--candidates";
  const rows = pins(candidate).map((app) =>
    JSON.parse(
      readFileSync(
        join(out, `${app.sha.slice(0, 12)}${candidate ? "-candidate" : ""}.json`),
        "utf8",
      ),
    ),
  );
  process.stdout.write(`${JSON.stringify(expanded(rows, revision, candidate), null, 2)}\n`);
}
