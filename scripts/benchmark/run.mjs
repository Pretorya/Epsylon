import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse, stringify } from "yaml";
import assistedBaseline from "../../docs/spikes/assisted-0.9.1.json" with { type: "json" };
import apps from "./apps.json" with { type: "json" };
import {
  assist,
  candidateRepos,
  digest,
  followUp,
  followUpRepos,
  proposal,
  snapshot,
} from "./assisted.mjs";
import { configure, inputs, reviewedLock } from "./configure.mjs";
import { markers, offlineMatches, postgresRun, review } from "./postgres.mjs";
import { eligible, migrationSkipped, report } from "./report.mjs";

const [optIn, work, out, builder, proxy, profile, selected, sample] = process.argv.slice(2);
if (
  optIn !== "--allow-public-builds" ||
  !builder?.startsWith("epsylon-bench-") ||
  !proxy ||
  !existsSync(join(work, "docker"))
)
  throw Error("Use run.sh");
const env = { PATH: process.env.PATH, HOME: work, DOCKER_CONFIG: join(work, "docker") };
function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    encoding: "utf8",
    env,
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
  if (result.error?.code === "ETIMEDOUT") return { ...result, status: 124 };
  if (result.error) throw result.error;
  return result;
}
function checked(cmd, args, options) {
  const result = run(cmd, args, options);
  if (result.status !== 0) throw Error(`${cmd} exited ${result.status}`);
  return result.stdout;
}

function checkout({ repo, sha }, root) {
  const archive = join(work, `${sha}.tar.gz`);
  if (!existsSync(archive))
    checked("curl", [
      "-q",
      "--retry",
      "2",
      "-fsSL",
      `https://codeload.github.com/${repo}/tar.gz/${sha}`,
      "-o",
      archive,
    ]);
  mkdirSync(root);
  // The root directory of an archive requested by full SHA contains the same SHA.
  const header = checked("tar", ["-tzf", archive]);
  if (!header.startsWith(`${repo.split("/")[1]}-${sha}/`))
    throw Error("Unexpected source revision");
  checked("tar", [
    "--no-same-owner",
    "--no-same-permissions",
    "--strip-components=1",
    "-xzf",
    archive,
    "-C",
    root,
  ]);
  for (const link of checked("find", [root, "-type", "l", "-print0"]).split("\0").filter(Boolean)) {
    if (!checked("realpath", ["-m", link]).startsWith(`${root}/`)) throw Error("External link");
  }
}

// Runs in the container. Return a status and a predicate, never the Location or body.
async function offlineProbe() {
  for (let i = 0; i < 20; i++) {
    try {
      const response = await fetch("http://127.0.0.1:3000/", {
        redirect: "manual",
        signal: AbortSignal.timeout(3000),
      });
      const guest =
        new URL(response.headers.get("location") || "/", response.url).pathname ===
        "/api/auth/guest";
      console.log(JSON.stringify([response.status, guest]));
      process.exit(0);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  process.exit(1);
}

function startup(tag, values, result, app) {
  const runtime = { ...env, ...values };
  const pass = Object.keys(values).flatMap((name) => ["-e", name]);
  try {
    const container = run(
      "docker",
      [
        "run",
        "-d",
        "--pull=never",
        "--network=none",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--pids-limit=256",
        "--memory=1g",
        "--name",
        tag,
        ...pass,
        tag,
      ],
      { env: runtime },
    );
    if (container.status !== 0) {
      result.startup = "failed";
      return;
    }
    const probe = `await (${offlineProbe.toString()})()`;
    const response = run("docker", ["exec", tag, "node", "--input-type=module", "-e", probe]);
    const [code, guest] =
      response.status === 0 && /^\[\d{3},(?:true|false)\]$/.test(response.stdout.trim())
        ? JSON.parse(response.stdout)
        : ["failed", false];
    result.startup = code;
    if ((comparison || database || expanded) && app.repo === "vercel/chatbot")
      result.guestRedirect = code === 307 && guest;
    if (result.startup === "failed" || result.startup >= 400) {
      // Only include known error names. A stack trace can contain build inputs.
      const { stdout, stderr } = run("docker", ["logs", "--tail", "100", tag]);
      result.startupErrors = markers(stdout + stderr);
    }
  } finally {
    run("docker", ["rm", "-fv", tag]);
  }
}

const candidates = profile === "--candidates";
const expanded = profile === "--assisted" || candidates;
const fixes = profile === "--fixes";
const conditional = profile === "--conditional";
const database = conditional || profile === "--postgres";
const artifacts = profile === "--artifacts";
const matrix = profile === "--matrix";
const comparison = matrix || profile === "--comparison";
const lock = comparison
  ? reviewedLock(selected)
  : database &&
      (!selected || selected === "ixartz/Next-js-Boilerplate") &&
      process.env.EPSYLON_IXARTZ_LOCK
    ? reviewedLock(process.env.EPSYLON_IXARTZ_LOCK)
    : undefined;

function fixer(cwd) {
  return (...args) =>
    JSON.parse(
      checked(process.execPath, [resolve("dist/cli.js"), "fix", "--cwd", cwd, "--json", ...args]),
    ).data;
}
function standaloneEdit(app, cwd) {
  const fix = fixer(cwd);
  const expected = proposal(app.repo);
  if (expected?.file !== "next.config.ts") return false;
  const preview = fix();
  if (preview.action !== "preview" || preview.diff !== expected.diff)
    throw Error("Review the Next.js config change");
  if (fix("--apply", preview.previewId).action !== "applied") throw Error("Edit failed");
  return true;
}

function runDoctorLog(cwd, path) {
  const step = run(process.execPath, [
    resolve("dist/cli.js"),
    "doctor",
    "--json",
    "--cwd",
    cwd,
    "--build-log",
    path,
  ]);
  const data = JSON.parse(step.stdout).data;
  if (!Array.isArray(data?.artifactDiagnostics)) throw Error("Missing artifact diagnostic");
  return data.artifactDiagnostics;
}

function benchmark(app, mode, useProxy = false) {
  const variant = artifacts ? (useProxy ? "approved" : "restricted") : database ? "postgres" : mode;
  const key = `${app.sha.slice(0, 12)}-${variant}`;
  // An unnamed package inherits its directory name during init. Keep that
  // name identical without sharing the checkout or generated files.
  const root = matrix || expanded ? join(work, mode, app.sha.slice(0, 12)) : join(work, key);
  if (matrix || expanded) mkdirSync(join(work, mode), { recursive: true });
  const cwd = join(root, app.root ?? ".");
  checkout(app, root);
  const result = {
    mode,
    init: null,
    plan: null,
    check: null,
    build: null,
    startup: null,
    adjustments: [],
    risks: [],
    migration: null,
    skippedMigration: false,
  };
  const cli = (command) => {
    const step = run(process.execPath, [resolve("dist/cli.js"), command, "--cwd", cwd, "--json"]);
    const data = JSON.parse(step.stdout);
    if (data.command !== command || ![0, 1].includes(step.status))
      throw Error("Invalid CLI result");
    result[command] = step.status;
    writeFileSync(join(out, `${key}.${command}.json`), step.stdout);
    return data.data;
  };
  if (database) {
    const checked = review(app, root);
    if (checked.blocked) return { ...result, blocked: checked.blocked };
  }
  cli("init");
  if (result.init !== 0) return result;
  if (fixes || conditional) result.approvals = followUp(app, root, cwd, fixer(cwd));
  let reviewed;
  if (matrix || expanded) {
    const before = snapshot(root, cwd);
    result.initial = digest(before);
    if (
      candidates &&
      !assistedBaseline.rows.some(
        (r) =>
          r.repo === app.repo && r.sha === app.sha && r.initial === result.initial && !r.counted,
      )
    )
      throw Error("Unexpected candidate pin or initial tree");
    result.approvals = expanded
      ? followUp(app, root, cwd, fixer(cwd), before, candidates)
      : mode === "assisted"
        ? assist(app, root, cwd, fixer(cwd), before)
        : [];
    reviewed = snapshot(root, cwd);
    result.reviewed = digest(reviewed);
  }
  const path = join(cwd, "epsylon.yaml");
  const manifest = parse(readFileSync(path, "utf8"));
  if (mode === "configured") {
    const applied = comparison && standaloneEdit(app, cwd);
    if (applied) result.automatic = ["fix --apply: standalone output in next.config.ts"];
    const ixartz = database && app.repo === "ixartz/Next-js-Boilerplate";
    if (ixartz && !lock) return { ...result, blocked: "missing-reviewed-ixartz-lock" };
    result.adjustments = conditional
      ? []
      : configure(
          app,
          cwd,
          manifest,
          comparison || ixartz ? { applied, lock } : artifacts ? { restricted: true } : undefined,
        );
    if (database && app.repo === "vercel/chatbot") {
      const route = join(cwd, "app/(auth)/api/auth/epsylon-benchmark");
      mkdirSync(route);
      writeFileSync(
        join(route, "route.ts"),
        `import { connection } from "next/server";
import { getUser } from "@/lib/db/queries";
export async function GET() {
  await connection();
  const users = await getUser("probe@example.invalid");
  return Response.json({ ok: users.length === 0 });
}
`,
      );
      result.adjustments.push(
        "Add a benchmark-only route calling the app's getUser with a missing synthetic email",
      );
    }
    if (database && app.repo === "nextjs/saas-starter") {
      const route = join(cwd, "app/api/epsylon-benchmark");
      mkdirSync(route);
      writeFileSync(
        join(route, "route.ts"),
        `import { db } from "@/lib/db/drizzle";
import { users } from "@/lib/db/schema";
export const dynamic = "force-dynamic";
export async function GET() {
  const rows = await db.select({id: users.id}).from(users).limit(1);
  return Response.json({ok: rows.length === 0});
}
`,
      );
      result.adjustments.push(
        "Add a benchmark-only route reading users with the app's Drizzle client",
      );
    }
    if (!conditional) writeFileSync(path, stringify(manifest));
  }
  const plan = cli("plan");
  cli("check");
  if (matrix || expanded) {
    const source = snapshot(root, cwd);
    result.source = digest(source);
    if (
      mode !== "configured" &&
      (!isDeepStrictEqual(source, reviewed) ||
        (!result.approvals.length && result.initial !== result.source))
    )
      throw Error("Source edits outside review");
  }
  result.risks = (plan?.migrationRisks ?? []).map((r) => r.path);
  if (
    ((mode === "original" && app.risk) ||
      ((mode === "assisted" || candidates) &&
        app.risk &&
        !result.approvals.some((a) => a.file === "package.json")) ||
      app.migration === "blocked") &&
    (result.plan !== 1 || !plan?.migrationRisks?.some((r) => r.kind === app.risk))
  )
    throw Error(`Expected migration safeguard for ${app.repo}`);
  if (result.plan !== 0 || result.risks.length) return result;
  const file = join(cwd, ".epsylon/Dockerfile");
  const dockerfile = readFileSync(file, "utf8");
  if (artifacts && useProxy) {
    // Keep identical npm ci inputs. Only the build step opts into the benchmark proxy.
    if (!dockerfile.includes("\nRUN npm run build\n")) throw Error("Unexpected build command");
    writeFileSync(
      file,
      dockerfile.replace("\nRUN npm run build\n", "\nRUN NODE_USE_ENV_PROXY=1 npm run build\n"),
    );
  }
  if (manifest.database.migrations) {
    const command = dockerfile.match(/FROM deps AS migrator[\s\S]*?\nCMD (.+)\n/)?.[1];
    if (
      !command ||
      !readFileSync(join(cwd, ".epsylon/docker-compose.migrate.yml"), "utf8").includes(
        "target: migrator",
      )
    )
      throw Error("Missing migration stage");
    result.migration = JSON.parse(command);
    if (conditional || (expanded && app.repo === "vercel/chatbot")) result.conditional = true;
  }
  const values = inputs(app, manifest, mode, comparison || database);
  if (database && app.repo === "ixartz/Next-js-Boilerplate") {
    delete values.NEXT_PUBLIC_BETTER_STACK_SOURCE_TOKEN;
    delete values.NEXT_PUBLIC_BETTER_STACK_INGESTING_HOST;
    result.adjustments.push("Leave optional Better Stack forwarding unset");
  }
  const base = dockerfile.match(/^FROM (node:\d+-alpine) AS base/m)?.[1];
  if (!base) throw Error("Unexpected base image");
  const tag = `${builder}-${key}`;
  const args = [
    "buildx",
    "build",
    "--builder",
    builder,
    "--load",
    "--progress=plain",
    "--build-context",
    `${base}=docker-image://mirror.gcr.io/library/${base}`,
    "--build-arg",
    `HTTPS_PROXY=${proxy}`,
    "--build-arg",
    `HTTP_PROXY=${proxy}`,
  ];
  for (const name of Object.keys(values)) {
    if (name.startsWith("NEXT_PUBLIC_") || name === "EPSYLON_BUILD_ID")
      args.push("--build-arg", name);
    else args.push("--secret", `id=${name},env=${name}`);
  }
  function build(migrator = false) {
    const path = join(out, `${key}${migrator ? "-migrate" : ""}.log`);
    const log = openSync(path, "w");
    try {
      const flags = migrator ? ["--target", "migrator", "-t", `${tag}-migrate`] : ["-t", tag];
      return run("docker", [...args, ...flags, "-f", file, root], {
        env: { ...env, ...values },
        timeout: 1200000,
        stdio: ["ignore", log, log],
      }).status;
    } finally {
      closeSync(log);
      if (migrationSkipped(readFileSync(path, "utf8"))) result.skippedMigration = true;
    }
  }
  try {
    result.build = build();
    if (artifacts || result.build !== 0) return result;
    startup(tag, values, result, app);
    if (!database) return result;
    if (!offlineMatches(review(app), result)) return { ...result, blocked: "offline-control" };
    if (!eligible(app, result)) return { ...result, blocked: "unreviewed-migration-or-build" };
    if (app.repo === "umami-software/umami") {
      values.APP_SECRET = randomBytes(32).toString("hex");
      result.adjustments.push("Supply disposable APP_SECRET at runtime only");
      result.runtimeControl = {};
      startup(tag, values, result.runtimeControl, app);
    }
    result.migrationBuild = build(true);
    if (result.migrationBuild !== 0) return result;
    result.postgres = postgresRun({ app, root, result, tag, values, run, env });
  } finally {
    run("docker", ["image", "rm", tag], { timeout: 30000 });
    if (database) run("docker", ["image", "rm", `${tag}-migrate`], { timeout: 30000 });
  }
  return result;
}

if (
  checked("docker", ["network", "inspect", builder, "-f", "{{.Internal}}"]).trim() !== "true" ||
  checked("docker", [
    "inspect",
    `buildx_buildkit_${builder}0`,
    "-f",
    "{{.HostConfig.NetworkMode}}",
  ]).trim() !== builder
)
  throw Error("Expected an isolated BuildKit network");
if (profile === "--automatic") {
  const { replay } = await import("./automatic.mjs");
  replay({ work, out, builder, proxy, env, checkout, run, selected });
} else if (profile === "--artifact-builds") {
  const { cliDownloads } = await import("./cli-downloads.mjs");
  cliDownloads({ apps, work, out, proxy, builder, env, checkout, run });
} else if (fixes || expanded) {
  const samples = apps.filter(
    (app) =>
      (candidates
        ? candidateRepos.includes(app.repo)
        : expanded || followUpRepos.includes(app.repo)) &&
      (!selected || app.repo === selected),
  );
  if (!samples.length) throw Error("Unknown sample");
  if (expanded) {
    const first = ["mickasmt/next-saas-stripe-starter", "spliit-app/spliit", "vercel/chatbot"];
    const priority = (app) => (first.includes(app.repo) ? first.indexOf(app.repo) : first.length);
    samples.sort((a, b) => priority(a) - priority(b));
  }
  for (const app of samples) {
    const mode = candidates ? "candidate" : "assisted";
    process.stdout.write(`${app.repo} ${mode}\n`);
    const result = benchmark(app, mode);
    writeFileSync(
      join(out, `${app.sha.slice(0, 12)}${candidates ? "-candidate" : ""}.json`),
      JSON.stringify({ repo: app.repo, sha: app.sha, ...result }, null, 2),
    );
  }
} else if (artifacts) {
  const app = apps.find((a) => a.repo === "prisma/nextjs-prisma-postgres-demo");
  if (app?.sha !== "46c82a2d42053ca6d65608263bd3f9b6a06b9f3b") throw Error("Review demo pin");
  const rows = [];
  for (const useProxy of [false, true]) {
    const variant = useProxy ? "approved" : "restricted";
    const run = benchmark(app, "configured", useProxy);
    const log = join(out, `${app.sha.slice(0, 12)}-${variant}.log`);
    const requested =
      existsSync(log) && /downloading (?:@next\/)?swc/i.test(readFileSync(log, "utf8"));
    const diagnostics = [];
    if (existsSync(log)) {
      const doctor = runDoctorLog(join(work, `${app.sha.slice(0, 12)}-${variant}`), log);
      for (const { artifact, stage, cause } of doctor) diagnostics.push({ artifact, stage, cause });
    }
    rows.push({ variant, nodeUseEnvProxy: useProxy, requested, build: run.build, diagnostics });
  }
  const { engineControls } = await import("./artifacts.mjs");
  const prisma = engineControls({ work, out, builder, proxy, run, diagnose: runDoctorLog });
  writeFileSync(
    join(out, "artifacts.json"),
    `${JSON.stringify(
      {
        repo: app.repo,
        sha: app.sha,
        network: "Internal BuildKit network with allowlisted HTTPS proxy for dependencies",
        prisma,
        rows,
      },
      null,
      2,
    )}\n`,
  );
  if (
    !rows.every((r) => r.requested) ||
    rows[0].build !== 1 ||
    rows[1].build !== 0 ||
    !rows[0].diagnostics.some(
      (d) => d.artifact === "swc" && d.stage === "build" && d.cause === "network",
    ) ||
    rows[1].diagnostics.length ||
    prisma.rows[0].build !== 1 ||
    prisma.rows[1].build !== 0 ||
    !prisma.rows[0].diagnostics.some(
      (d) => d.artifact === "prisma-engine" && d.stage === "generate" && d.cause === "network",
    ) ||
    prisma.rows[1].diagnostics.length
  )
    process.exitCode = 1;
} else if (database) {
  const rows = [];
  const samples = apps.filter((a) =>
    conditional ? a.repo === "vercel/chatbot" : !selected || selected === a.repo,
  );
  if (!samples.length) throw Error("Unknown sample");
  for (const app of samples) {
    process.stdout.write(`${app.repo} postgres\n`);
    const decision = review(app);
    const row = { repo: app.repo, sha: app.sha };
    if (decision.blocked) Object.assign(row, decision);
    else {
      let run;
      try {
        run = benchmark(app, "configured");
      } catch {
        // Checkout, CLI envelopes and generated files can contain arbitrary input.
        run = { blocked: "invalid-source-or-generated-output" };
      }
      row.offline = { startup: run.startup, errors: run.startupErrors ?? [] };
      if (run.guestRedirect !== undefined) row.offline.guestRedirect = run.guestRedirect;
      if (run.runtimeControl) row.runtimeControl = run.runtimeControl;
      row.adjustments = run.adjustments;
      if (conditional) row.approvals = run.approvals;
      row.steps = {
        init: run.init,
        plan: run.plan,
        check: run.check,
        build: run.build,
        migrationBuild: run.migrationBuild ?? null,
      };
      if (run.blocked) row.failed = run.blocked;
      else if (run.postgres) row.postgres = run.postgres;
      else
        row.failed =
          ["init", "plan", "build", "migrationBuild"].find((k) => run[k] !== 0) ?? "verification";
    }
    rows.push(row);
    writeFileSync(
      join(out, "postgres.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          profile: conditional ? "conditional" : "postgres",
          network:
            "BuildKit dependency proxy (HTTPS CONNECT allowlist), offline control, isolated PostgreSQL bridge",
          verified: rows.filter((r) => r.postgres?.verified).length,
          rows,
        },
        null,
        2,
      )}\n`,
    );
  }
  if (rows.some((row) => row.failed || (!row.blocked && !row.postgres?.verified)))
    process.exitCode = 1;
} else {
  const samples = apps.filter((app) => !sample || app.repo === sample);
  if (!samples.length) throw Error("Unknown sample");
  for (const mode of matrix ? ["original", "assisted", "configured"] : ["original", "configured"]) {
    for (const app of samples) {
      const key = `${app.sha.slice(0, 12)}-${mode}`;
      process.stdout.write(`${app.repo} ${mode}\n`);
      const result = benchmark(app, mode);
      writeFileSync(join(out, `${key}.json`), `${JSON.stringify(result, null, 2)}\n`);
    }
  }
  if (!matrix) {
    const results = report(out, comparison ? 8 : 6);
    writeFileSync(join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
    process.stdout.write(
      `Images: ${results.original} original, ${results.configured} configured, goal ${results.goal} of ${results.total}\n`,
    );
  }
}
