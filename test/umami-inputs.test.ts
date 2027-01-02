import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runInit } from "../src/commands/init.js";
import { runPlan } from "../src/commands/plan.js";
import { buildSecretNames, buildTimeVariables, generateCompose } from "../src/generators/docker.js";
import { prepareBuild } from "../src/local/plan.js";
import { readManifestFile } from "../src/manifest/document.js";
import { buildProgram } from "../src/program.js";

const io = { writeOut: () => {}, writeErr: () => {} };
const build =
  "npm-run-all check:env build:db check:db build:tracker build:recorder build:geo build:openapi build:packages build:app";
const db = "DATABASE_URL";
const geo = "SKIP_BUILD_GEO";
let app: string;
const file = (name: string) => join(app, name);
const yaml = () => file("epsylon.yaml");
const read = (name: string) => readFileSync(file(name), "utf8");

function scripts(command: string, extra = {}) {
  writeFileSync(
    file("package.json"),
    JSON.stringify({
      dependencies: { next: "16" },
      scripts: {
        build: command,
        "check:env": "node scripts/check-env.js",
        "build:geo": "node scripts/build-geo.js",
        "check:db": "node scripts/check-db.js",
        "build:app": "next build",
        ...extra,
      },
    }),
  );
}

beforeEach(() => {
  app = mkdtempSync(join(realpathSync(tmpdir()), "umami-inputs-"));
  cpSync(join(import.meta.dirname, "fixtures/umami-inputs/scripts"), file("scripts"), {
    recursive: true,
  });
  scripts(build);
  writeFileSync(file("package-lock.json"), "{}");
  writeFileSync(
    file("auth.ts"),
    "export function runtime(){return [process.env.APP_SECRET, process.env.DATABASE_URL]}",
  );
  writeFileSync(file(".env.example"), "DATABASE_URL=private-value\nAPP_SECRET=private-value");
  writeFileSync(
    file("schema.prisma"),
    'datasource db { provider = "postgresql" url = env("DATABASE_URL") }',
  );
  writeFileSync(
    file("scripts/check-db.js"),
    `
    if (process.env.SKIP_DB_CHECK) process.exit(0);
    if (!process.env.SKIP_DB_MIGRATION) execSync("prisma migrate deploy");
  `,
  );
  vi.stubEnv(db, "private-value");
  vi.stubEnv(geo, "private-value");
  expect(runInit({ cwd: app }, io)).toBe(0);
});

afterEach(() => {
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  rmSync(app, { recursive: true, force: true });
});

function output(...args: string[]) {
  let text = "";
  const write = (value: string) => {
    text += value;
  };
  buildProgram({ writeOut: write, writeErr: write }).parse(["fix", "--cwd", app, ...args], {
    from: "user",
  });
  expect(text).not.toContain("private-value");
  return text;
}
const fix = (name: string, ...args: string[]) =>
  JSON.parse(output("--json", "--build-input", name, ...args));

it("reports the conditional validator and optional download separately, preserving the migration guard", () => {
  const before = read("epsylon.yaml");
  const { data } = JSON.parse(output("--json", "--build-inputs"));
  const approved = data.environmentInputs.filter(
    (r: { decision: string }) => r.decision === "approval-required",
  );
  expect(approved).toMatchObject([
    { name: db, review: expect.stringMatching(/synthetic URL/), proposedDelivery: "build-secret" },
    {
      name: geo,
      requirement: "optional",
      review: expect.stringMatching(/GeoLite/),
      proposedDelivery: "build-secret",
    },
  ]);
  expect(output("--build-inputs")).toMatch(/environment validation.*GeoLite/s);
  expect(read("epsylon.yaml")).toBe(before);
  for (const name of [
    "SKIP_DB_CHECK",
    "SKIP_DB_MIGRATION",
    "APP_SECRET",
    "MAXMIND_LICENSE_KEY",
    "DATABASE_TYPE",
  ])
    expect(fix(name).data.previewId).toBeUndefined();
  for (const name of [db, geo]) {
    const { previewId } = fix(name).data;
    expect(fix(name, "--apply", previewId).data.action).toBe("applied");
  }
  expect(runPlan({ cwd: app }, io)).toBe(1);
});

it("requires fresh approvals after the split and produces only private mounts", () => {
  const before = fix(db).data.previewId;
  scripts(build.replace(" check:db", ""));
  expect(fix(db, "--apply", before).errors[0].code).toBe("FIX_PREVIEW_MISMATCH");
  const stale = fix(geo).data.previewId;
  const { data } = fix(db);
  expect(data.reason).toMatch(/remove build access before deployment/);
  expect(data.diff.split("\n").slice(3)).toEqual(["+      build: true", ""]);
  expect(fix(geo, "--apply", data.previewId).errors[0].code).toBe("FIX_PREVIEW_MISMATCH");
  expect(fix(db, "--apply", data.previewId).data.action).toBe("applied");
  expect(fix(geo, "--apply", stale).errors[0].code).toBe("FIX_PREVIEW_MISMATCH");
  const fresh = fix(geo).data;
  expect(fresh.reason).toMatch(/optional.*GeoLite/i);
  expect(fix(geo, "--apply", fresh.previewId).data.action).toBe("applied");
  for (const name of [db, geo]) expect(fix(name).data.action).toBe("unchanged");
  expect(runPlan({ cwd: app }, io)).toBe(0);
  const manifest = readManifestFile(yaml());
  expect(buildSecretNames(manifest).sort()).toEqual([db, geo]);
  expect(buildTimeVariables(manifest)).toEqual([]);
  expect(manifest.environment.variables).toEqual(
    expect.arrayContaining([
      { name: db, required: true, secret: true, build: true },
      { name: geo, required: false, secret: true, build: true },
      { name: "APP_SECRET", required: true, secret: true },
    ]),
  );
  const docker = read(".epsylon/Dockerfile");
  for (const name of [db, geo])
    expect(docker).toContain(`--mount=type=secret,id=${name},env=${name},required=true`);
  expect(docker).not.toMatch(/(?:ARG|ENV) (DATABASE_URL|SKIP_BUILD_GEO)/);
  expect(read("epsylon.yaml") + docker + generateCompose(manifest)).not.toContain("private-value");
  expect(() => prepareBuild(app, false, {})).toThrow(/only at runtime/);
});

it.each(["scripts/check-env.js", "scripts/build-geo.js"])(
  "requires the complete reviewed %s and invalidates stale IDs",
  (path) => {
    const id = fix(db).data.previewId;
    writeFileSync(file(path), `${read(path)}\nthrow Error('private-value');`);
    expect(fix(db, "--apply", id).errors[0].code).toBe("FIX_PREVIEW_MISMATCH");
    for (const name of [db, geo]) expect(fix(name).data.previewId).toBeUndefined();
  },
);

it("rejects unrelated scripts and explicit opt-outs", () => {
  scripts(build.replace("npm-run-all", "run-p"));
  for (const name of [db, geo]) expect(fix(name).data.previewId).toBeUndefined();
  scripts(build, { "build:geo": "node scripts/build-geo.js && echo done" });
  expect(fix(geo).data.previewId).toBeUndefined();
  scripts(build);
  writeFileSync(
    yaml(),
    read("epsylon.yaml").replace("name: DATABASE_URL", "name: DATABASE_URL\n      build: false"),
  );
  expect(fix(db).data.reason).toContain("build: false");
  writeFileSync(file("page.ts"), "console.log(process.env.SKIP_BUILD_GEO)");
  expect(fix(geo).data.previewId).toBeUndefined();
});

it("never proposes database bypass flags even when a build explicitly requests them", () => {
  scripts(build, { prebuild: "node scripts/guard.js" });
  writeFileSync(file("scripts/guard.js"), "checkMissing(['SKIP_DB_CHECK', 'SKIP_DB_MIGRATION'])");
  for (const name of ["SKIP_DB_CHECK", "SKIP_DB_MIGRATION"])
    expect(fix(name).data.previewId).toBeUndefined();
});
