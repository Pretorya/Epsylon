#!/usr/bin/env node
// Packs epsylon as npm would publish it, installs the tarball in a temporary
// directory, and runs the installed binary on a golden fixture (issue #73).
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const rules = readdirSync(join(root, "rules")).filter((name) => name.endsWith(".yaml"));
const ruleCount = rules.length;
const work = mkdtempSync(join(realpathSync(tmpdir()), "epsylon-pack-"));

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    ...options,
  });
}

function check(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
  console.log(`ok - ${message}`);
}

try {
  // Build as `prepack` would, then pack without lifecycle scripts: their output
  // (pnpm's "> epsylon build" banner in CI) would land on stdout before the JSON.
  run("pnpm", ["build"], { cwd: root, stdio: ["ignore", "inherit", "inherit"] });
  const [packed] = JSON.parse(
    run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", work], { cwd: root }),
  );
  const files = packed.files.map((file) => file.path);
  check(packed.name === "epsylon" && packed.version === version, "tarball name and version match");
  check(files.includes("dist/cli.js"), "tarball contains dist/cli.js");
  check(
    [...rules, "catalog/third-party-saas.yaml"].every((name) => files.includes(`rules/${name}`)),
    `tarball contains all ${ruleCount} bundled rules and the service catalogue`,
  );
  check(
    files.every((path) =>
      /^(?:dist\/[\w./-]+\.js(?:\.map)?|rules\/[\w./-]+\.yaml|rules\/README\.md|README(?:\.fr)?\.md|LICENSE|package\.json)$/.test(
        path,
      ),
    ),
    "tarball contains only compiled files, rule files, package metadata, READMEs and license",
  );

  const prefix = join(work, "install");
  run("npm", [
    "install",
    "--no-audit",
    "--no-fund",
    "--prefix",
    prefix,
    join(work, packed.filename),
  ]);
  const bin = join(prefix, "node_modules", ".bin", "epsylon");

  check(
    run(bin, ["--version"]).trim() === version,
    `installed epsylon --version prints ${version}`,
  );

  const app = join(work, "app");
  cpSync(join(root, "test", "fixtures", "next-postgres-vercel-minimal"), app, { recursive: true });
  const config = join(app, "next.config.mjs");
  const original = readFileSync(config, "utf8");
  function fixNext(...args) {
    return JSON.parse(run(bin, ["fix", "--cwd", app, "--json", ...args])).data;
  }
  const legacy = JSON.parse(run(bin, ["init", "--cwd", app, "--fix-next", "--json"])).data;
  const preview = fixNext();
  check(
    legacy.action === "preview" && legacy.diff === preview.diff,
    "fix and init --fix-next propose the same edit",
  );
  check(
    preview.action === "preview" && preview.previewId && readFileSync(config, "utf8") === original,
    "installed CLI previews standalone output without writing",
  );
  check(
    fixNext("--apply", preview.previewId).action === "applied" &&
      readFileSync(config, "utf8").includes('output: "standalone"') &&
      fixNext().action === "unchanged",
    "installed CLI applies the reviewed fix once",
  );
  for (const command of ["doctor", "init", "plan"]) {
    const envelope = JSON.parse(run(bin, [command, "--cwd", app, "--json"]));
    check(envelope.status === "success", `installed epsylon ${command} succeeds on the fixture`);
  }
  const diagnosis = JSON.parse(run(bin, ["doctor", "--cwd", app, "--json"]));
  check(
    diagnosis.data.readiness.groups.length === 6 && diagnosis.data.readiness.status === "partial",
    "installed doctor leaves readiness partial without local build evidence",
  );
  check(
    fixNext("--build-inputs").environmentInputs.length > 0 &&
      fixNext("--migrations").action === "unchanged" &&
      fixNext("--lockfile").action === "manual",
    "installed fix reviews inputs, migration hooks and the pnpm lock offline",
  );
  // Exercise build preflight without requiring a daemon or running fixture scripts.
  const build = spawnSync(bin, ["build", "--cwd", app, "--artifact-proxy", "--json"], {
    encoding: "utf8",
    env: { ...process.env, EPSYLON_ARTIFACT_PROXY: "invalid" },
  });
  const rejected = JSON.parse(build.stdout);
  check(
    build.status === 1 &&
      rejected.command === "build" &&
      rejected.errors[0].code === "INPUT_INVALID" &&
      rejected.errors[0].message.includes("EPSYLON_ARTIFACT_PROXY"),
    "installed build rejects an invalid proxy before starting Docker",
  );
  const report = JSON.parse(run(bin, ["check", "--cwd", app, "--json"]));
  const evaluated = Object.values(report.data.summary).reduce((sum, count) => sum + count, 0);
  check(report.status === "success", "installed epsylon check succeeds on the fixture");
  check(evaluated === ruleCount, `installed epsylon check evaluates all ${ruleCount} rules`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
