#!/usr/bin/env node
// Live checks for the 0.3 migration path on a real Coolify (#119): vercel.json routing in
// next.config, a cron run as a Coolify scheduled task with two containers (app + Postgres),
// deploy --env-file, the Postgres copy steps of MIGRATION.md, and status --probe.
//
//   node scripts/dogfood-migration-check.mjs prepare --app ~/epsylon-dogfood-app [--branch dogfood-0.3]
//   node scripts/dogfood-migration-check.mjs run --app ~/epsylon-dogfood-app \
//          --domain migrate.<ip-with-dashes>.sslip.io [--ssh root@<server>] [--timeout 900]
//
// `prepare` works on a branch of the app clone: it adds vercel.json (a redirect, a header, a
// rewrite and a yearly cron), imports .epsylon/vercel-routing.mjs in next.config.ts, adds `pg`
// and two routes (/api/epsylon-cron records a run when CRON_SECRET matches; /epsylon-db counts
// rows), then runs `init --force` and `plan` and commits. It does not push.
//
// `run` always creates a new Coolify application on --domain (never COOLIFY_DOMAIN of a real
// app), deploys it twice with --env-file, and checks each 0.3 feature. With --ssh it also copies
// a seeded local Postgres into the Coolify service with the commands MIGRATION.md gives;
// without it that check is skipped. The application is left in place: delete it in Coolify.
// Secrets are generated for the run, written to a 0600 file outside the repository, and never
// printed.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const CLI = join(root, "dist", "cli.js");
const CRON_PATH = "/api/epsylon-cron";
const HEADER = "x-epsylon-dogfood";
const SEED_ROWS = 42;
const SOURCE_CONTAINER = "epsylon-dogfood-source";
const RESTORE_FLAGS = "--no-owner --no-privileges --clean --if-exists --exit-on-error";

const VERCEL_JSON = {
  redirects: [{ source: "/epsylon-old", destination: "/epsylon-check", permanent: false }],
  headers: [{ source: "/epsylon-check", headers: [{ key: HEADER, value: "0.3" }] }],
  rewrites: [{ source: "/epsylon-alias", destination: "/epsylon-check" }],
  // Once a year: the run executes it on demand through the Coolify API.
  crons: [{ path: CRON_PATH, schedule: "0 5 1 1 *" }],
};

const NEXT_CONFIG = `import type { NextConfig } from "next";
import { headers, redirects, rewrites } from "./.epsylon/vercel-routing.mjs";

const nextConfig: NextConfig = {
  output: "standalone",
  redirects,
  headers,
  rewrites,
};

export default nextConfig;
`;

const DB_LIB = `// Added by Epsylon's 0.3 dogfood check (#119).
import { Pool } from "pg";

export const pool = new Pool({ connectionString: process.env.DATABASE_URL });

export async function count(table: string): Promise<number> {
  const exists = await pool.query("SELECT to_regclass($1) AS name", [table]);
  if (exists.rows[0]?.name === null) {
    return -1;
  }
  const result = await pool.query(\`SELECT count(*)::int AS n FROM \${table}\`);
  return result.rows[0]?.n ?? 0;
}
`;

const CRON_ROUTE = `// Added by Epsylon's 0.3 dogfood check (#119). Called by the Coolify scheduled task.
import { pool } from "../../../lib/epsylon-db";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (request.headers.get("authorization") !== \`Bearer \${process.env.CRON_SECRET}\`) {
    return new Response("unauthorized\\n", { status: 401 });
  }
  await pool.query("CREATE TABLE IF NOT EXISTS epsylon_cron_runs (ran_at timestamptz DEFAULT now())");
  await pool.query("INSERT INTO epsylon_cron_runs DEFAULT VALUES");
  return new Response("ok\\n");
}
`;

const DB_ROUTE = `// Added by Epsylon's 0.3 dogfood check (#119). Row counts, -1 when a table is missing.
import { count } from "../../lib/epsylon-db";

export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json({
    items: await count("epsylon_items"),
    cronRuns: await count("epsylon_cron_runs"),
  });
}
`;

const FILES = {
  "vercel.json": `${JSON.stringify(VERCEL_JSON, null, 2)}\n`,
  "next.config.ts": NEXT_CONFIG,
  [join("lib", "epsylon-db.ts")]: DB_LIB,
  [join("app", "api", "epsylon-cron", "route.ts")]: CRON_ROUTE,
  [join("app", "epsylon-db", "route.ts")]: DB_ROUTE,
};

const args = parseArgs(process.argv.slice(2));
const app = resolve(args.app ?? join(homedir(), "epsylon-dogfood-app"));

if (args.command === "prepare") {
  prepare();
} else if (args.command === "run") {
  await run();
} else {
  fail(
    "usage: dogfood-migration-check.mjs prepare|run --app <path> [--branch <name>] [--domain <host>] [--ssh <user@host>]",
  );
}

function prepare() {
  requireFile(join(app, "app", "epsylon-check", "route.ts"), "run the 0.2 `prepare` first");
  const branch = args.branch ?? "dogfood-0.3";
  if (spawnSync("git", ["-C", app, "diff", "--quiet", "--", ".", ":!epsylon.yaml"]).status !== 0) {
    fail(`${app} has uncommitted changes besides epsylon.yaml; commit or stash them first`);
  }
  git("checkout", "--", "epsylon.yaml");
  git("checkout", "-B", branch);
  build();
  for (const [path, source] of Object.entries(FILES)) {
    mkdirSync(join(app, path, ".."), { recursive: true });
    writeFileSync(join(app, path), source, "utf8");
  }
  const pkg = JSON.parse(readFileSync(join(app, "package.json"), "utf8"));
  if (!pkg.dependencies?.pg) {
    execFileSync("pnpm", ["add", "pg@8.13.1"], { cwd: app, stdio: "inherit" });
    execFileSync("pnpm", ["add", "-D", "@types/pg@8.11.10"], { cwd: app, stdio: "inherit" });
  }
  // init --force reads the app as a user's would be read: Postgres, crons, routing, CRON_SECRET.
  execFileSync("node", [CLI, "init", "--cwd", app, "--force"], { stdio: "inherit" });
  execFileSync("node", [CLI, "plan", "--cwd", app], { stdio: "inherit" });
  git("add", "-A");
  const staged = spawnSync("git", ["-C", app, "diff", "--cached", "--quiet"]);
  if (staged.status === 0) {
    log("Nothing to commit: the app is already prepared.");
  } else {
    git("commit", "-m", "chore: add the Epsylon 0.3 dogfood checks");
  }
  log(`Prepared branch ${branch}. Push it before \`run\`:`);
  log(`  git -C ${app} push -u origin ${branch}`);
}

async function run() {
  loadEnvFile();
  for (const name of ["COOLIFY_TOKEN", "EPSYLON_GIT_REPOSITORY"]) {
    if (!process.env[name]) {
      fail(`${name} is not set (export it or put it in ~/.epsylon-coolify.env)`);
    }
  }
  if (!args.domain) {
    fail("--domain is required: a hostname used only by this check, never a real app's domain");
  }
  const domain = args.domain.replace(/^https?:\/\//, "").replace(/\/$/, "");
  if (
    process.env.COOLIFY_DOMAIN &&
    domain === process.env.COOLIFY_DOMAIN.replace(/^https?:\/\//, "")
  ) {
    fail("--domain must differ from COOLIFY_DOMAIN: this check creates a new application on it");
  }
  requireFile(join(app, CRON_PATH.replace(/^\//, "app/"), "route.ts"), "run `prepare` first");
  const branch = execFileSync("git", ["-C", app, "branch", "--show-current"], {
    encoding: "utf8",
  }).trim();
  build();

  const manifestPath = join(app, "epsylon.yaml");
  const manifestText = readFileSync(manifestPath, "utf8");
  writeFileSync(
    manifestPath,
    manifestText.replace(/^(\s*applicationUuid:).*$/m, "$1 null"),
    "utf8",
  );

  const api = `${String(process.env.COOLIFY_URL)
    .replace(/\/+$/, "")
    .replace(/\/api\/v1$/, "")}/api/v1`;
  const origin = `https://${domain}`;
  const timeoutSeconds = Number(args.timeout ?? 900);
  const secretsDir = mkdtempSync(join(tmpdir(), "epsylon-dogfood-"));
  const envFile = join(secretsDir, ".env.production");
  const password = randomBytes(18).toString("hex");
  const cronSecret = randomBytes(18).toString("hex");
  // Values for the manifest's variables come only from --env-file.
  const deployEnv = { ...process.env, COOLIFY_DOMAIN: domain, EPSYLON_GIT_BRANCH: branch };
  for (const name of [
    "EPSYLON_CHECK",
    "NEXT_PUBLIC_EPSYLON_BUILD",
    "DATABASE_URL",
    "CRON_SECRET",
    "POSTGRES_PASSWORD",
  ]) {
    delete deployEnv[name];
  }
  const results = [];
  const check = (label, passed, text) => results.push({ label, passed, text });

  log(
    `Branch ${branch}, hostname ${domain}${args.ssh ? `, data copy over ssh ${args.ssh}` : ", no --ssh: data copy skipped"}`,
  );
  const migration = readFileSync(join(app, ".epsylon", "MIGRATION.md"), "utf8");
  check(
    "Plan",
    migration.includes(`pg_restore ${RESTORE_FLAGS}`),
    "MIGRATION.md gives the pg_restore step this check runs",
  );
  check("Plan", migration.includes("## Cutover"), "MIGRATION.md ends with the cutover checklist");
  check(
    "Plan",
    existsSync(join(app, ".epsylon", "vercel-routing.mjs")),
    "plan wrote .epsylon/vercel-routing.mjs",
  );

  let uuid = null;
  let taskUuid = null;
  try {
    for (const [index, value] of [`round1-${Date.now()}`, `round2-${Date.now()}`].entries()) {
      const label = `Deploy ${index + 1}`;
      writeEnv(envFile, {
        EPSYLON_CHECK: value,
        NEXT_PUBLIC_EPSYLON_BUILD: value,
        DATABASE_URL: `postgres://epsylon:${password}@postgres:5432/epsylon`,
        CRON_SECRET: cronSecret,
        POSTGRES_PASSWORD: password,
      });
      log(`\n${label}: EPSYLON_CHECK=${value}`);
      const deploy = cli(
        [
          "deploy",
          "--cwd",
          app,
          "--json",
          "--wait",
          "--timeout",
          String(timeoutSeconds),
          "--env-file",
          envFile,
        ],
        deployEnv,
      );
      if (deploy.envelope?.status !== "success") {
        fail(`${label}: epsylon deploy failed (${describeErrors(deploy)})`);
      }
      const data = deploy.envelope.data;
      uuid = data.serviceUuid;
      log(
        `${label}: application ${uuid}${data.created ? " (created)" : ""}, deployment ${data.deploymentUuid} ${data.wait?.deploymentStatus}`,
      );
      check(
        label,
        data.wait?.deploymentStatus === "finished",
        "deploy --wait saw the deployment finish",
      );
      check(
        label,
        JSON.stringify(data.envFile?.used ?? []) ===
          JSON.stringify([
            "CRON_SECRET",
            "DATABASE_URL",
            "EPSYLON_CHECK",
            "NEXT_PUBLIC_EPSYLON_BUILD",
            "POSTGRES_PASSWORD",
          ]),
        `--env-file supplied every value (used: ${(data.envFile?.used ?? []).join(", ")})`,
      );
      check(
        label,
        !deploy.stdout.includes(password) &&
          !deploy.stdout.includes(cronSecret) &&
          !deploy.stderr.includes(cronSecret),
        "no secret value in the output",
      );
      const tasks = data.crons?.tasks ?? [];
      const expected = index === 0 ? "created" : "unchanged";
      check(
        label,
        tasks.length === 1 && tasks[0].path === CRON_PATH && tasks[0].action === expected,
        `the cron task was ${expected} (${tasks.map((t) => `${t.path} ${t.action}`).join(", ") || "none"})`,
      );
      check(
        label,
        (data.crons?.warnings ?? []).length === 0,
        "no time zone warning (server on UTC)",
      );
      taskUuid = tasks[0]?.taskUuid ?? taskUuid;

      const served = await fetchText(`${origin}/epsylon-check`);
      check(
        label,
        served.body === value,
        `/epsylon-check serves this deploy's value (got ${JSON.stringify(served.body)})`,
      );
      check(label, served.headers.get(HEADER) === "0.3", "the vercel.json header is applied");
      const redirect = await fetchText(`${origin}/epsylon-old`, { redirect: "manual" });
      check(
        label,
        redirect.status === 307 &&
          (redirect.headers.get("location") ?? "").endsWith("/epsylon-check"),
        `the vercel.json redirect answers 307 to /epsylon-check (got ${redirect.status} ${redirect.headers.get("location")})`,
      );
      const alias = await fetchText(`${origin}/epsylon-alias`);
      check(label, alias.body === value, "the vercel.json rewrite serves /epsylon-check");

      if (index === 0) {
        if (args.ssh) {
          await copyData(uuid, check);
        } else {
          check("Data", null, "copy with the MIGRATION.md steps (skipped: no --ssh)");
        }
        await runCron(api, uuid, taskUuid, check);
      } else {
        const db = await fetchJson(`${origin}/epsylon-db`);
        if (args.ssh) {
          check(
            label,
            db?.items === SEED_ROWS,
            `the copied rows survive the redeploy (${db?.items})`,
          );
        }
        check(
          label,
          (db?.cronRuns ?? 0) >= 1,
          `the cron run survives the redeploy (${db?.cronRuns})`,
        );
      }
    }

    const probe = cli(["status", "--cwd", app, "--json", "--probe"], deployEnv);
    const p = probe.envelope?.data?.probe;
    log(
      `\nProbe: ${p ? `${p.hostname} -> ${p.addresses.join(", ")}, server ${p.server.host}, HTTPS ${p.https.status ?? p.https.error}` : describeErrors(probe)}`,
    );
    check(
      "Status",
      probe.status === 0 && p?.ok === true,
      "status --probe says the hostname is ready",
    );
    const cron = probe.envelope?.data?.crons?.[0];
    check(
      "Status",
      cron?.path === CRON_PATH && cron?.lastRun === "success",
      `status lists the cron and its last run (${cron?.lastRun})`,
    );
  } finally {
    rmSync(secretsDir, { recursive: true, force: true });
    writeFileSync(manifestPath, manifestText, "utf8");
    spawnSync("docker", ["rm", "-f", SOURCE_CONTAINER], { stdio: "ignore" });
  }

  log("\nSummary");
  let ok = true;
  for (const { label, passed, text } of results) {
    ok &&= passed !== false;
    log(`${passed === null ? "skip" : passed ? "ok  " : "FAIL"} ${label}: ${text}`);
  }
  log(
    `\nCoolify application ${uuid} is left in place on ${domain}: delete it in Coolify when done.`,
  );
  log(ok ? "All checks passed." : "Some checks failed. Copy this output into the issue.");
  process.exitCode = ok ? 0 : 1;
}

/** Seed a local Postgres, then dump, copy and restore it as MIGRATION.md says, over ssh. */
async function copyData(uuid, check) {
  const ssh = args.ssh;
  spawnSync("docker", ["rm", "-f", SOURCE_CONTAINER], { stdio: "ignore" });
  execFileSync(
    "docker",
    [
      "run",
      "-d",
      "--name",
      SOURCE_CONTAINER,
      "-e",
      "POSTGRES_PASSWORD=source",
      "postgres:16-alpine",
    ],
    { stdio: "ignore" },
  );
  for (
    let i = 0;
    spawnSync("docker", ["exec", SOURCE_CONTAINER, "pg_isready", "-U", "postgres"]).status !== 0;
    i += 1
  ) {
    if (i > 30) {
      fail("the local source Postgres did not start");
    }
    await sleep(1000);
  }
  await sleep(2000);
  execFileSync("docker", [
    "exec",
    SOURCE_CONTAINER,
    "psql",
    "-U",
    "postgres",
    "-q",
    "-c",
    `CREATE TABLE epsylon_items (id serial PRIMARY KEY, label text); INSERT INTO epsylon_items (label) SELECT 'item ' || n FROM generate_series(1, ${SEED_ROWS}) n;`,
  ]);
  execFileSync("docker", [
    "exec",
    SOURCE_CONTAINER,
    "pg_dump",
    "--format=custom",
    "--no-owner",
    "--no-privileges",
    "-U",
    "postgres",
    "--file=/tmp/epsylon.dump",
  ]);
  const dump = join(mkdtempSync(join(tmpdir(), "epsylon-dump-")), "epsylon.dump");
  execFileSync("docker", ["cp", `${SOURCE_CONTAINER}:/tmp/epsylon.dump`, dump]);
  execFileSync("scp", ["-q", dump, `${ssh}:/tmp/epsylon.dump`]);
  rmSync(dump, { force: true });
  const remote = [
    `container=$(docker ps --filter 'name=postgres-${uuid}' --format '{{.Names}}' | head -n 1)`,
    'docker cp /tmp/epsylon.dump "$container":/tmp/epsylon.dump',
    `docker exec "$container" pg_restore ${RESTORE_FLAGS} -U epsylon -d epsylon /tmp/epsylon.dump`,
    'docker exec "$container" rm /tmp/epsylon.dump && rm /tmp/epsylon.dump',
    `docker exec "$container" psql -U epsylon -d epsylon -At -c 'SELECT count(*) FROM epsylon_items'`,
  ].join(" && ");
  const restored = spawnSync("ssh", [ssh, remote], { encoding: "utf8" });
  const target = Number(restored.stdout.trim().split("\n").at(-1));
  check(
    "Data",
    restored.status === 0 && target === SEED_ROWS,
    `pg_dump -> scp -> pg_restore copied ${SEED_ROWS} rows (target has ${restored.status === 0 ? target : restored.stderr.trim().slice(0, 120)})`,
  );
  const db = await fetchJson(`https://${args.domain}/epsylon-db`);
  check("Data", db?.items === SEED_ROWS, `the app reads the copied rows (${db?.items})`);
}

/** Run the cron task now through the Coolify API and check that it reached the route. */
async function runCron(api, uuid, taskUuid, check) {
  if (taskUuid === null) {
    check("Cron", false, "no task to run");
    return;
  }
  const base = `/applications/${encodeURIComponent(uuid)}/scheduled-tasks/${encodeURIComponent(taskUuid)}`;
  const task = (
    await coolify(api, "GET", `/applications/${encodeURIComponent(uuid)}/scheduled-tasks`)
  ).find((t) => t.uuid === taskUuid);
  check(
    "Cron",
    task?.container === "app",
    `the task runs in the app container (${task?.container})`,
  );
  await coolify(api, "POST", `${base}/execute`);
  let last;
  for (let i = 0; i < 40; i += 1) {
    await sleep(3000);
    const runs = await coolify(api, "GET", `${base}/executions`);
    last = Array.isArray(runs) ? runs[0] : undefined;
    if (last && last.status !== "running") {
      break;
    }
  }
  check(
    "Cron",
    last?.status === "success",
    `the run succeeded with two containers and CRON_SECRET (${last?.status})`,
  );
  const db = await fetchJson(`https://${args.domain}/epsylon-db`);
  check(
    "Cron",
    (db?.cronRuns ?? 0) >= 1,
    `the route recorded the run in Postgres (${db?.cronRuns})`,
  );
}

function writeEnv(path, values) {
  const text = Object.entries(values)
    .map(([name, value]) => `${name}="${value}"`)
    .join("\n");
  writeFileSync(path, `${text}\n`, { encoding: "utf8", mode: 0o600 });
}

function cli(cliArgs, env) {
  const result = spawnSync("node", [CLI, ...cliArgs], { encoding: "utf8", env });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    envelope: parseJson(result.stdout),
  };
}

function describeErrors(result) {
  return (
    result.envelope?.errors?.map((e) => `${e.code}: ${e.message}`).join("; ") ??
    result.stderr.trim()
  );
}

async function coolify(api, method, path) {
  let reason = "no answer";
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    if (attempt > 1) {
      await sleep(2000 * attempt);
    }
    try {
      const response = await fetch(`${api}${path}`, {
        method,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${process.env.COOLIFY_TOKEN}`,
        },
      });
      if (response.status >= 500 && method === "GET") {
        reason = `HTTP ${response.status}`;
        continue;
      }
      if (!response.ok) {
        fail(`Coolify API ${response.status} on ${method} ${path}`);
      }
      return response.json();
    } catch (error) {
      if (method !== "GET") {
        throw error;
      }
      reason = error instanceof Error ? (error.cause?.message ?? error.message) : String(error);
    }
  }
  fail(`could not reach the Coolify API at ${api} after 4 attempts: ${reason}`);
}

async function fetchText(url, init = {}) {
  let last = { status: 0, body: "no answer", headers: new Headers() };
  for (let i = 0; i < 24; i += 1) {
    try {
      const response = await fetch(url, { cache: "no-store", ...init });
      last = {
        status: response.status,
        body: (await response.text()).trim(),
        headers: response.headers,
      };
      if (response.status < 500) {
        return last;
      }
    } catch (error) {
      last = { ...last, body: error instanceof Error ? error.message : String(error) };
    }
    await sleep(5000);
  }
  return last;
}

async function fetchJson(url) {
  return parseJson((await fetchText(url)).body);
}

function loadEnvFile() {
  const file = join(homedir(), ".epsylon-coolify.env");
  if (!existsSync(file)) {
    return;
  }
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].trim().replace(/^(['"])(.*)\1$/, "$2");
    }
  }
}

function build() {
  execFileSync("pnpm", ["build"], { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
}

function git(...gitArgs) {
  execFileSync("git", ["-C", app, ...gitArgs], { stdio: "inherit" });
}

function requireFile(path, hint) {
  if (!existsSync(path)) {
    fail(`${path} is missing: ${hint}`);
  }
}

function parseArgs(argv) {
  const parsed = { command: argv[0] };
  for (let i = 1; i < argv.length; i += 2) {
    parsed[argv[i].replace(/^--/, "")] = argv[i + 1];
  }
  return parsed;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

function log(text) {
  console.log(text);
}

function fail(text) {
  console.error(`error: ${text}`);
  process.exit(1);
}
