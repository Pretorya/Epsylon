#!/usr/bin/env node
// Live check for issue #58 (and #59): does each `epsylon deploy` start exactly one
// Coolify deployment, and does that deployment see the environment values sent by
// the same command?
//
//   node scripts/dogfood-deploy-check.mjs prepare --app ~/epsylon-dogfood-app
//   node scripts/dogfood-deploy-check.mjs run --app ~/epsylon-dogfood-app [--fresh]
//          [--cli "npx --yes epsylon@0.1.0"] [--timeout 900]
//
// `prepare` adds a route that prints EPSYLON_CHECK at request time, declares the
// variable in epsylon.yaml, runs `plan`, and commits in the app clone. It does not
// push: Coolify clones from git, so push before `run`.
//
// `run` deploys twice with two different EPSYLON_CHECK values. After each deploy it
// waits for the new Coolify deployments to finish and fetches /epsylon-check.
// Secrets come from the environment (or ~/.epsylon-coolify.env) and are never printed.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseDocument } from "yaml";

const root = resolve(import.meta.dirname, "..");
const VARIABLE = "EPSYLON_CHECK";
const ROUTE = join("app", "epsylon-check", "route.ts");
const ROUTE_SOURCE = `// Added by Epsylon's dogfood check (#58). Reads the value when the request is served.
export const dynamic = "force-dynamic";

export function GET() {
  return new Response(\`\${process.env.${VARIABLE} ?? "missing"}\\n\`);
}
`;

const args = parseArgs(process.argv.slice(2));
const app = resolve(args.app ?? join(homedir(), "epsylon-dogfood-app"));

if (args.command === "prepare") {
  prepare();
} else if (args.command === "run") {
  await run();
} else {
  fail("usage: dogfood-deploy-check.mjs prepare|run --app <path> [--fresh] [--cli <command>]");
}

function prepare() {
  requireFile(join(app, "epsylon.yaml"), "run epsylon init in the app first");
  build();
  mkdirSync(join(app, "app", "epsylon-check"), { recursive: true });
  writeFileSync(join(app, ROUTE), ROUTE_SOURCE, "utf8");

  const manifestPath = join(app, "epsylon.yaml");
  const document = parseDocument(readFileSync(manifestPath, "utf8"));
  const variables = document.getIn(["environment", "variables"]);
  const names = (variables?.items ?? []).map((item) => item.get("name"));
  if (!names.includes(VARIABLE)) {
    const entry = document.createNode({ name: VARIABLE, required: true, secret: false });
    document.addIn(["environment", "variables"], entry);
    // init writes `variables: []`; keep the block style of the rest of the file.
    document.getIn(["environment", "variables"], true).flow = false;
    writeFileSync(manifestPath, document.toString(), "utf8");
  }

  execFileSync("node", [join(root, "dist", "cli.js"), "plan", "--cwd", app], {
    stdio: "inherit",
  });
  git("add", ROUTE, "epsylon.yaml", ".epsylon");
  const staged = spawnSync("git", ["-C", app, "diff", "--cached", "--quiet"]);
  if (staged.status === 0) {
    log("Nothing to commit: the app is already prepared.");
  } else {
    git("commit", "-m", `chore: add ${VARIABLE} route for the Epsylon deploy check`);
    log("Committed in the app clone. Push it before `run`:");
  }
  log(`  git -C ${app} push`);
}

async function run() {
  loadEnvFile();
  for (const name of [
    "COOLIFY_TOKEN",
    "COOLIFY_DOMAIN",
    "EPSYLON_GIT_REPOSITORY",
    "EPSYLON_GIT_BRANCH",
  ]) {
    if (!process.env[name]) {
      fail(`${name} is not set (export it or put it in ~/.epsylon-coolify.env)`);
    }
  }
  const manifestPath = join(app, "epsylon.yaml");
  requireFile(join(app, ROUTE), "run `prepare` first, then push the app");
  const cli = args.cli ? args.cli.split(" ") : ["node", join(root, "dist", "cli.js")];
  if (!args.cli) {
    build();
  }

  if (args.fresh) {
    const text = readFileSync(manifestPath, "utf8");
    writeFileSync(manifestPath, text.replace(/^(\s*applicationUuid:).*$/m, "$1 null"), "utf8");
    log(
      "--fresh: cleared target.coolify.applicationUuid, the first deploy creates an application.",
    );
  }

  const api = apiRoot(manifestPath);
  const url = `https://${process.env.COOLIFY_DOMAIN.replace(/^https?:\/\//, "").replace(/\/$/, "")}/epsylon-check`;
  const timeoutMs = Number(args.timeout ?? 900) * 1000;
  const results = [];

  for (const [index, value] of [`round1-${Date.now()}`, `round2-${Date.now()}`].entries()) {
    const label = `Deploy ${index + 1}`;
    log(`\n${label}: ${VARIABLE}=${value}`);
    const before = applicationUuid(manifestPath);
    const known = before
      ? new Set((await deployments(api, before)).map((d) => d.deployment_uuid))
      : new Set();
    const started = Date.now();

    const deploy = spawnSync(cli[0], [...cli.slice(1), "deploy", "--cwd", app, "--json"], {
      encoding: "utf8",
      env: { ...process.env, [VARIABLE]: value },
    });
    const envelope = parseJson(deploy.stdout);
    if (deploy.status !== 0 || envelope?.status !== "success") {
      const message = envelope?.errors
        ?.map((error) => `${error.code}: ${error.message}`)
        .join("; ");
      fail(`${label}: epsylon deploy failed (${message ?? deploy.stderr.trim()})`);
    }
    const uuid = envelope.data.serviceUuid;
    log(`${label}: application ${uuid}${envelope.data.created ? " (created)" : ""}`);
    if (envelope.data.deploymentUuid) {
      log(`${label}: epsylon reported deployment ${envelope.data.deploymentUuid}`);
    }

    // Coolify may queue a deployment a moment after the API answers: wait a little before counting.
    await sleep(10_000);
    const fresh = await waitForDeployments(api, uuid, known, started, timeoutMs, label);
    const statuses = fresh.map((d) => `${d.deployment_uuid}=${d.status}`).join(", ");
    log(`${label}: ${fresh.length} new Coolify deployment(s): ${statuses || "none"}`);

    const served = await fetchValue(url, timeoutMs);
    log(`${label}: ${url} answered ${JSON.stringify(served)}`);
    results.push({
      label,
      deployments: fresh.length,
      allFinished: fresh.length > 0 && fresh.every((d) => d.status === "finished"),
      reported: envelope.data.deploymentUuid ?? null,
      reportedFound: envelope.data.deploymentUuid
        ? fresh.some((d) => d.deployment_uuid === envelope.data.deploymentUuid)
        : null,
      expected: value,
      served,
    });
  }

  log("\nSummary");
  let ok = true;
  for (const result of results) {
    const checks = [
      [result.deployments === 1, `exactly one deployment (got ${result.deployments})`],
      [result.allFinished, "deployment finished"],
      [
        result.served === result.expected,
        `serves the value sent by this deploy (got ${JSON.stringify(result.served)})`,
      ],
    ];
    if (result.reportedFound !== null) {
      checks.push([result.reportedFound, "the deployment id epsylon printed is the one that ran"]);
    }
    for (const [passed, text] of checks) {
      ok &&= passed;
      log(`${passed ? "ok  " : "FAIL"} ${result.label}: ${text}`);
    }
  }
  log(ok ? "\nAll checks passed." : "\nSome checks failed. Copy this output into issue #58.");
  process.exitCode = ok ? 0 : 1;
}

async function waitForDeployments(api, uuid, known, started, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const fresh = (await deployments(api, uuid)).filter(
      (d) => !known.has(d.deployment_uuid) && Date.parse(d.created_at) >= started - 60_000,
    );
    const pending = fresh.filter((d) => ["queued", "in_progress"].includes(d.status));
    if (fresh.length > 0 && pending.length === 0) {
      return fresh;
    }
    if (Date.now() > deadline) {
      fail(`${label}: Coolify deployments did not finish in time (${fresh.length} seen)`);
    }
    await sleep(10_000);
  }
}

async function deployments(api, uuid) {
  const body = await coolify(api, `/deployments/applications/${encodeURIComponent(uuid)}?take=20`);
  const list = Array.isArray(body) ? body : body?.deployments;
  return Array.isArray(list) ? list : [];
}

async function coolify(api, path) {
  let response;
  try {
    response = await fetch(`${api}${path}`, {
      headers: { Accept: "application/json", Authorization: `Bearer ${process.env.COOLIFY_TOKEN}` },
    });
  } catch (error) {
    const reason = error instanceof Error ? (error.cause?.message ?? error.message) : String(error);
    fail(`could not reach the Coolify API at ${api}: ${reason}`);
  }
  if (!response.ok) {
    fail(`Coolify API ${response.status} on GET ${path}`);
  }
  return response.json();
}

async function fetchValue(url, timeoutMs) {
  const deadline = Date.now() + Math.min(timeoutMs, 180_000);
  let last = "no answer";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { cache: "no-store" });
      last = (await response.text()).trim();
      if (response.ok) {
        return last;
      }
      last = `HTTP ${response.status}: ${last.slice(0, 80)}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await sleep(5_000);
  }
  return last;
}

function apiRoot(manifestPath) {
  const fromManifest = parseDocument(readFileSync(manifestPath, "utf8")).getIn([
    "target",
    "coolify",
    "apiUrl",
  ]);
  const base = fromManifest || process.env.COOLIFY_URL;
  if (!base) {
    fail("COOLIFY_URL is not set and target.coolify.apiUrl is null");
  }
  return `${String(base)
    .replace(/\/+$/, "")
    .replace(/\/api\/v1$/, "")}/api/v1`;
}

function applicationUuid(manifestPath) {
  return (
    parseDocument(readFileSync(manifestPath, "utf8")).getIn([
      "target",
      "coolify",
      "applicationUuid",
    ]) ?? null
  );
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
  for (let i = 1; i < argv.length; i += 1) {
    const key = argv[i].replace(/^--/, "");
    if (key === "fresh") {
      parsed.fresh = true;
    } else {
      parsed[key] = argv[i + 1];
      i += 1;
    }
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
