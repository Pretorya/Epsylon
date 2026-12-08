#!/usr/bin/env node
// Live checks on a real Coolify: #58/#59 (one deployment per deploy, variables before the
// build) and the 0.2 dogfood #72 (deploy --wait, status, NEXT_PUBLIC_* at build time, and a
// private repository through a deploy key when COOLIFY_PRIVATE_KEY_UUID is set).
//
//   node scripts/dogfood-deploy-check.mjs prepare --app ~/epsylon-dogfood-app
//   node scripts/dogfood-deploy-check.mjs run --app ~/epsylon-dogfood-app [--fresh]
//          [--timeout 900] [--cli "npx --yes epsylon@0.1.0"]
//
// `prepare` adds two routes to the app and declares their variables in epsylon.yaml:
//   /epsylon-check  prints EPSYLON_CHECK when the request is served (runtime value);
//   /epsylon-build  prints NEXT_PUBLIC_EPSYLON_BUILD as inlined by next build (build value).
// It runs `plan` and commits in the app clone. It does not push: Coolify clones from git.
//
// `run` deploys twice with two values. With the CLI from this repository it uses
// `deploy --wait` and `status`. With --cli (an older release) it only checks what that
// release can do, and waits on the Coolify API itself.
// Secrets come from the environment (or ~/.epsylon-coolify.env) and are never printed.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseDocument } from "yaml";

const root = resolve(import.meta.dirname, "..");
const VARIABLE = "EPSYLON_CHECK";
const BUILD_VARIABLE = "NEXT_PUBLIC_EPSYLON_BUILD";
const ROUTE = join("app", "epsylon-check", "route.ts");
const BUILD_ROUTE = join("app", "epsylon-build", "route.ts");
const ROUTE_SOURCE = `// Added by Epsylon's dogfood check (#58). Reads the value when the request is served.
export const dynamic = "force-dynamic";

export function GET() {
  return new Response(\`\${process.env.${VARIABLE} ?? "missing"}\\n\`);
}
`;
const BUILD_ROUTE_SOURCE = `// Added by Epsylon's dogfood check (#72). Rendered once by next build: the value is the
// one Compose passed as a build argument, not the runtime environment.
export const dynamic = "force-static";

export function GET() {
  return new Response(\`\${process.env.${BUILD_VARIABLE} ?? "missing"}\\n\`);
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
  for (const [route, source] of [
    [ROUTE, ROUTE_SOURCE],
    [BUILD_ROUTE, BUILD_ROUTE_SOURCE],
  ]) {
    mkdirSync(join(app, route, ".."), { recursive: true });
    writeFileSync(join(app, route), source, "utf8");
  }

  const manifestPath = join(app, "epsylon.yaml");
  const document = parseDocument(readFileSync(manifestPath, "utf8"));
  const variables = document.getIn(["environment", "variables"]);
  const names = (variables?.items ?? []).map((item) => item.get("name"));
  let changed = false;
  for (const name of [VARIABLE, BUILD_VARIABLE]) {
    if (!names.includes(name)) {
      document.addIn(
        ["environment", "variables"],
        document.createNode({ name, required: true, secret: false }),
      );
      changed = true;
    }
  }
  if (changed) {
    // init writes `variables: []`; keep the block style of the rest of the file.
    document.getIn(["environment", "variables"], true).flow = false;
    writeFileSync(manifestPath, document.toString(), "utf8");
  }

  execFileSync("node", [join(root, "dist", "cli.js"), "plan", "--cwd", app], {
    stdio: "inherit",
  });
  git("add", ROUTE, BUILD_ROUTE, "epsylon.yaml", ".epsylon");
  const staged = spawnSync("git", ["-C", app, "diff", "--cached", "--quiet"]);
  if (staged.status === 0) {
    log("Nothing to commit: the app is already prepared.");
  } else {
    git("commit", "-m", "chore: add the Epsylon dogfood check routes");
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
  const legacy = Boolean(args.cli);
  const hasBuildRoute = existsSync(join(app, BUILD_ROUTE));
  const privateKey = Boolean(process.env.COOLIFY_PRIVATE_KEY_UUID);
  const cli = legacy ? args.cli.split(" ") : ["node", join(root, "dist", "cli.js")];
  if (!legacy) {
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
  const origin = `https://${process.env.COOLIFY_DOMAIN.replace(/^https?:\/\//, "").replace(/\/$/, "")}`;
  const timeoutSeconds = Number(args.timeout ?? 900);
  const timeoutMs = timeoutSeconds * 1000;
  const mode = legacy
    ? `legacy CLI (${args.cli})`
    : `this repository's CLI with --wait and status${privateKey ? ", deploy key" : ""}`;
  log(`Mode: ${mode}`);
  const results = [];

  for (const [index, value] of [`round1-${Date.now()}`, `round2-${Date.now()}`].entries()) {
    const label = `Deploy ${index + 1}`;
    log(`\n${label}: ${VARIABLE}=${value}${hasBuildRoute ? `, ${BUILD_VARIABLE}=${value}` : ""}`);
    const before = applicationUuid(manifestPath);
    const known = before
      ? new Set((await deployments(api, before)).map((d) => d.deployment_uuid))
      : new Set();
    const started = Date.now();

    const deployArgs = ["deploy", "--cwd", app, "--json"];
    if (!legacy) {
      deployArgs.push("--wait", "--timeout", String(timeoutSeconds));
    }
    const deploy = spawnSync(cli[0], [...cli.slice(1), ...deployArgs], {
      encoding: "utf8",
      env: { ...process.env, [VARIABLE]: value, [BUILD_VARIABLE]: value },
    });
    const envelope = parseJson(deploy.stdout);
    if (deploy.status !== 0 || envelope?.status !== "success") {
      const message = envelope?.errors
        ?.map((error) => `${error.code}: ${error.message}`)
        .join("; ");
      fail(`${label}: epsylon deploy failed (${message ?? deploy.stderr.trim()})`);
    }
    const data = envelope.data;
    const uuid = data.serviceUuid;
    log(`${label}: application ${uuid}${data.created ? " (created)" : ""}`);
    if (data.deploymentUuid) {
      log(`${label}: epsylon reported deployment ${data.deploymentUuid}`);
    }
    if (data.wait) {
      log(
        `${label}: --wait saw ${data.wait.deploymentStatus}, ${data.wait.probe.url} answered HTTP ${data.wait.probe.status}`,
      );
    }

    if (legacy) {
      // Coolify may queue a deployment a moment after the API answers.
      await sleep(10_000);
    }
    const fresh = await waitForDeployments(api, uuid, known, started, timeoutMs, label);
    const statuses = fresh.map((d) => `${d.deployment_uuid}=${d.status}`).join(", ");
    log(`${label}: ${fresh.length} new Coolify deployment(s): ${statuses || "none"}`);

    const served = await fetchValue(`${origin}/epsylon-check`, timeoutMs);
    log(`${label}: /epsylon-check answered ${JSON.stringify(served)}`);
    const built = hasBuildRoute ? await fetchValue(`${origin}/epsylon-build`, timeoutMs) : null;
    if (built !== null) {
      log(`${label}: /epsylon-build answered ${JSON.stringify(built)}`);
    }

    let status = null;
    if (!legacy) {
      const run = spawnSync(
        "node",
        [join(root, "dist", "cli.js"), "status", "--cwd", app, "--json"],
        {
          encoding: "utf8",
          env: process.env,
        },
      );
      status = parseJson(run.stdout);
      const last = status?.data?.lastDeployment;
      log(
        `${label}: status reports ${last ? `${last.deploymentUuid} (${last.status})` : JSON.stringify(status?.errors ?? "nothing")}`,
      );
    }

    // Coolify hides private_key_id; the deploy key route stores the SSH URL instead.
    let sshRepository = false;
    if (privateKey) {
      const repository =
        (await coolify(api, `/applications/${encodeURIComponent(uuid)}`))?.git_repository ?? null;
      sshRepository = typeof repository === "string" && /^(?:ssh:\/\/|[\w.-]+@)/.test(repository);
      log(`${label}: Coolify git_repository is ${JSON.stringify(repository)}`);
    }

    const checks = [
      [fresh.length === 1, `exactly one deployment (got ${fresh.length})`],
      [fresh.length > 0 && fresh.every((d) => d.status === "finished"), "deployment finished"],
      [
        served === value,
        `serves the runtime value sent by this deploy (got ${JSON.stringify(served)})`,
      ],
    ];
    if (data.deploymentUuid) {
      checks.push([
        fresh.some((d) => d.deployment_uuid === data.deploymentUuid),
        "the deployment id epsylon printed is the one that ran",
      ]);
    }
    if (built !== null) {
      checks.push([
        built === value,
        `the build saw ${BUILD_VARIABLE} (got ${JSON.stringify(built)})`,
      ]);
    }
    if (!legacy) {
      const probe = data.wait?.probe?.status;
      checks.push([
        data.wait?.deploymentStatus === "finished" && probe >= 200 && probe < 400,
        "deploy --wait returned after a finished deployment and a 2xx/3xx answer",
      ]);
      const last = status?.data?.lastDeployment;
      checks.push([
        status?.status === "success" &&
          status.data.applicationUuid === uuid &&
          last?.deploymentUuid === data.deploymentUuid &&
          last?.status === "finished",
        "status shows this application and this finished deployment",
      ]);
    }
    if (privateKey) {
      checks.push([sshRepository, "the application clones with the deploy key"]);
    }
    results.push({ label, checks });
  }

  log("\nSummary");
  let ok = true;
  for (const result of results) {
    for (const [passed, text] of result.checks) {
      ok &&= passed;
      log(`${passed ? "ok  " : "FAIL"} ${result.label}: ${text}`);
    }
  }
  log(ok ? "\nAll checks passed." : "\nSome checks failed. Copy this output into the issue.");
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

/** GET on the Coolify API. Retries network errors and 5xx: the API drops connections under build load. */
async function coolify(api, path) {
  let reason = "no answer";
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    if (attempt > 1) {
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
    let response;
    try {
      response = await fetch(`${api}${path}`, {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${process.env.COOLIFY_TOKEN}`,
        },
      });
    } catch (error) {
      reason = error instanceof Error ? (error.cause?.message ?? error.message) : String(error);
      continue;
    }
    if (response.status >= 500) {
      reason = `HTTP ${response.status}`;
      continue;
    }
    if (!response.ok) {
      fail(`Coolify API ${response.status} on GET ${path}`);
    }
    return response.json();
  }
  fail(`could not reach the Coolify API at ${api} after 4 attempts: ${reason}`);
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
