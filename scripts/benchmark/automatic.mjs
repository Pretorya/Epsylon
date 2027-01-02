import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import baseline from "../../docs/spikes/assisted-0.9.1.json" with { type: "json" };
import apps from "./apps.json" with { type: "json" };
import { digest, snapshot } from "./assisted.mjs";
import { driver } from "./cli-downloads.mjs";
import { inputs } from "./configure.mjs";
import { hasImageEvidence, migrationSkipped } from "./report.mjs";

export function replay({ work, out, builder, proxy, env, checkout, run, selected }) {
  const samples = apps.filter((a) => !selected || selected === a.repo);
  if (!samples.length) throw Error("Unknown sample");
  const stripe = "mickasmt/next-saas-stripe-starter";
  samples.sort((a, b) => Number(b.repo === stripe) - Number(a.repo === stripe));
  for (const app of samples) {
    const { repo, sha } = app;
    process.stdout.write(`${repo} automatic\n`);
    const key = sha.slice(0, 12);
    const root = join(work, key);
    const cwd = join(root, app.root ?? ".");
    checkout(app, root);
    const cli = (cmd, extra = {}, args = []) =>
      run(process.execPath, [resolve("dist/cli.js"), cmd, "--cwd", cwd, "--json", ...args], {
        env: { ...env, ...extra },
        timeout: 1300000,
      });
    const init = cli("init").status;
    // Match #292, then include even generated output in the integrity check.
    const initial = digest(snapshot(root, cwd));
    if (init !== 0 || initial !== baseline.rows.find((r) => r.sha === sha)?.initial)
      throw Error(`Unexpected post-init digest for ${repo}`);
    const original = snapshot(root);
    const before = digest(original);
    const manifest = parse(readFileSync(join(cwd, "epsylon.yaml"), "utf8"));
    const log = join(out, `${key}.log`);
    const file = join(work, `${key}.Dockerfile`);
    const tmp = join(work, `${key}-tmp`);
    mkdirSync(tmp);
    const PATH = driver(work, builder, proxy, log, true, file);
    const step = cli("build", { ...inputs(app, manifest, "automatic", false), PATH, TMPDIR: tmp }, [
      "--auto",
      "--timeout",
      "1200",
    ]);
    const { data, status, errors, command } = JSON.parse(step.stdout);
    const { auto, image, cleanupFailures, stage } = data;
    let removed = null;
    if (image) {
      if (!/^epsylon-[a-f0-9-]+:runner$/.test(image.tag)) throw Error("Unexpected tag");
      removed = run("docker", ["image", "rm", image.tag], { timeout: 60000 }).status === 0;
    }
    const after = snapshot(root);
    const source = digest(after);
    // Check separately so no command runs between init and build --auto.
    const check = cli("check").status;
    const built = existsSync(file);
    if (built && !readFileSync(log, "utf8").trim()) throw Error("Missing build log");
    const dockerfile = built ? readFileSync(file, "utf8") : "";
    const migration = JSON.parse(
      dockerfile.match(/FROM deps AS migrator[\s\S]*?\nCMD (.+)\n/)?.[1] ?? "null",
    );
    if (command !== "build" || !auto.enabled || ![0, 1].includes(step.status))
      throw Error("Invalid build envelope");
    const row = {
      repo,
      sha,
      mode: "automatic",
      initial,
      before,
      source,
      init,
      check,
      plan: auto.planDirectory === ".epsylon/" ? 0 : 1,
      build: built ? step.status : null,
      stage,
      status,
      error: errors?.[0]?.code ?? null,
      config: auto.config,
      edits: auto.edits.map((e) => e.file),
      integrity: auto.integrity,
      cleanup: auto.cleanup,
      clean: cleanupFailures.length === 0 && readdirSync(tmp).length === 0,
      image: image?.id ?? null,
      removed,
      migration,
      risks: app.risk ? [app.risk] : [],
      skippedMigration: existsSync(log) ? migrationSkipped(readFileSync(log, "utf8")) : null,
      approvals: [],
      adjustments: [],
    };
    writeFileSync(join(out, `${key}.json`), JSON.stringify(row, null, 2));
    if (!row.clean || removed === false || !isDeepStrictEqual(original, after))
      throw Error("Cleanup or integrity failure");
  }
}

const fields = new Set(
  "repo sha mode initial before source init check plan build stage status error config edits integrity cleanup clean image removed migration risks skippedMigration approvals adjustments counted outcome".split(
    " ",
  ),
);

function score(app, row, reference) {
  const { repo, sha } = app;
  if (
    row?.repo !== repo ||
    row.sha !== sha ||
    reference.repo !== repo ||
    reference.sha !== sha ||
    Object.keys(row).some((k) => !fields.has(k)) ||
    row.mode !== "automatic" ||
    row.initial !== reference.initial ||
    row.before !== row.initial ||
    row.source !== row.before ||
    !isDeepStrictEqual(row.approvals, []) ||
    !isDeepStrictEqual(row.adjustments, []) ||
    !isDeepStrictEqual(row.risks, app.risk ? [app.risk] : [])
  )
    throw Error(`Unexpected automatic source or inputs for ${repo}`);
  const { config, edits, stage, build } = row;
  if (
    config !== null &&
    (Object.keys(config ?? {}).length !== 2 ||
      !["created", "updated", "unchanged"].includes(config?.action) ||
      !/^next\.config\.(ts|mjs|js|cjs)$/.test(config.file))
  )
    throw Error("Unexpected configuration");
  if (!isDeepStrictEqual(edits, config && config.action !== "unchanged" ? [config.file] : []))
    throw Error("Missing temporary edit evidence");
  if (
    app.risk &&
    (row.plan !== 1 ||
      stage !== "plan" ||
      row.error !== "PLAN_INVALID" ||
      build !== null ||
      config !== null)
  )
    throw Error("Missing migration refusal");
  if (
    !["plan", "docker", "build"].includes(stage) ||
    ![0, 1].includes(row.plan) ||
    (stage !== "plan" && (row.plan !== 0 || !config)) ||
    (stage === "plan" && row.error === "AUTO_CONFIG_UNSAFE" && (config || row.plan !== 0)) ||
    (stage === "build") !== (build !== null) ||
    row.init !== 0 ||
    ![0, 1].includes(row.check) ||
    row.integrity !== "unchanged" ||
    row.cleanup !== "complete" ||
    row.clean !== true ||
    (build === null
      ? row.skippedMigration !== null
      : ![0, 1].includes(build) || typeof row.skippedMigration !== "boolean")
  )
    throw Error(`Incomplete automatic evidence for ${repo}`);
  const success = row.status === "success";
  if (
    success
      ? build !== 0 ||
        stage !== "build" ||
        !config ||
        row.error !== null ||
        !/^sha256:[a-f0-9]{64}$/.test(row.image) ||
        row.removed !== true
      : row.status !== "error" ||
        !row.error ||
        row.image !== null ||
        row.removed !== null ||
        build === 0
  )
    throw Error(`Inconsistent build evidence for ${repo}`);
  const counted = success && hasImageEvidence(app, row);
  const outcome = counted ? "built" : stage === "plan" ? "refused" : "failed";
  return { ...row, counted, outcome };
}

export function automatic(rows, cliRevision) {
  if (rows.length !== apps.length || !/^[a-f0-9]{40}$/.test(cliRevision))
    throw Error("Incomplete replay");
  const scored = apps.map((app, i) => score(app, rows[i], baseline.rows[i]));
  const count = (fn) => scored.filter(fn).length;
  return {
    protocol: "automatic-0.9.1",
    cliRevision,
    total: scored.length,
    observed: {
      images: count((r) => r.counted),
      edited: count((r) => r.edits.length > 0),
      noOp: count((r) => r.config?.action === "unchanged"),
      refused: count((r) => r.outcome === "refused"),
      failed: count((r) => r.outcome === "failed"),
      http: "not-run",
      postgres: "not-run",
    },
    rows: scored,
  };
}

if (import.meta.main) {
  const [out, revision] = process.argv.slice(2);
  const rows = apps.map(({ sha }) =>
    JSON.parse(readFileSync(join(out, `${sha.slice(0, 12)}.json`), "utf8")),
  );
  process.stdout.write(`${JSON.stringify(automatic(rows, revision), null, 2)}\n`);
}
