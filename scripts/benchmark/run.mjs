import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse, stringify } from "yaml";
import apps from "./apps.json" with { type: "json" };
import { configure, inputs } from "./configure.mjs";
import { migrationSkipped, report } from "./report.mjs";

const [optIn, work, out, builder, proxy] = process.argv.slice(2);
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

function startup(tag, values, result) {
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
    const probe = `for(let i=0;i<20;i++){try{const r=await fetch("http://127.0.0.1:3000/",{redirect:"manual",signal:AbortSignal.timeout(3000)});console.log(r.status);process.exit(0)}catch{await new Promise(r=>setTimeout(r,500))}}process.exit(1)`;
    const response = run("docker", ["exec", tag, "node", "--input-type=module", "-e", probe]);
    result.startup =
      response.status === 0 && /^\d{3}$/.test(response.stdout.trim())
        ? Number(response.stdout)
        : "failed";
    if (result.startup === "failed" || result.startup >= 400) {
      // Only include known error names. A stack trace can contain build inputs.
      const { stdout, stderr } = run("docker", ["logs", "--tail", "100", tag]);
      result.startupErrors = [
        ...new Set(
          (stdout + stderr).match(
            /PrismaClient(?:Initialization|KnownRequest|UnknownRequest|Validation)Error|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ZodError|TypeError|P10\d\d/g,
          ) ?? [],
        ),
      ];
    }
  } finally {
    run("docker", ["rm", "-fv", tag]);
    run("docker", ["image", "rm", tag]);
  }
}

function benchmark(app, mode) {
  const key = `${app.sha.slice(0, 12)}-${mode}`;
  const root = join(work, key);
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
  cli("init");
  if (result.init !== 0) return result;
  const path = join(cwd, "epsylon.yaml");
  const manifest = parse(readFileSync(path, "utf8"));
  if (mode === "configured") {
    result.adjustments = configure(app, cwd, manifest);
    writeFileSync(path, stringify(manifest));
  }
  const plan = cli("plan");
  cli("check");
  result.risks = (plan?.migrationRisks ?? []).map((r) => r.path);
  if (
    ((mode === "original" && app.risk) || app.migration === "blocked") &&
    (result.plan !== 1 || !plan?.migrationRisks?.some((r) => r.kind === app.risk))
  )
    throw Error(`Expected migration safeguard for ${app.repo}`);
  if (result.plan !== 0 || result.risks.length) return result;
  const file = join(cwd, ".epsylon/Dockerfile");
  const dockerfile = readFileSync(file, "utf8");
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
  }
  const values = inputs(app, manifest, mode);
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
    "-t",
    tag,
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
  const log = openSync(join(out, `${key}.log`), "w");
  try {
    result.build = run("docker", [...args, "-f", file, root], {
      env: { ...env, ...values },
      timeout: 1200000,
      stdio: ["ignore", log, log],
    }).status;
  } finally {
    closeSync(log);
  }
  const output = readFileSync(join(out, `${key}.log`), "utf8");
  result.skippedMigration = migrationSkipped(output);
  if (result.build === 0) startup(tag, values, result);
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
for (const mode of ["original", "configured"]) {
  for (const app of apps) {
    const key = `${app.sha.slice(0, 12)}-${mode}`;
    process.stdout.write(`${app.repo} ${mode}\n`);
    const result = benchmark(app, mode);
    writeFileSync(join(out, `${key}.json`), `${JSON.stringify(result, null, 2)}\n`);
  }
}
const results = report(out);
writeFileSync(join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
process.stdout.write(
  `Images: ${results.original} original, ${results.configured} configured, goal ${results.goal} of ${results.total}\n`,
);
