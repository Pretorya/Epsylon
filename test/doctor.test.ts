import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runDoctor } from "../src/commands/doctor.js";
import { runInit } from "../src/commands/init.js";
import { readManifestFile, writeManifestFile } from "../src/manifest/document.js";
import { buildProgram } from "../src/program.js";

const temp: string[] = [];
function directory() {
  const dir = mkdtempSync(join(tmpdir(), "epsylon-doctor-"));
  temp.push(dir);
  return dir;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
  process.exitCode = undefined;
});
function app(fields = {}) {
  const cwd = directory();
  const dependencies = { next: "16.5.0" };
  writeFileSync(
    join(cwd, "package.json"),
    JSON.stringify({ name: "shop", dependencies, scripts: { build: "next build" }, ...fields }),
  );
  writeFileSync(
    join(cwd, "package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: { "": { dependencies }, "node_modules/next": { version: dependencies.next } },
    }),
  );
  return cwd;
}
function output() {
  let out = "",
    err = "";
  return {
    io: {
      writeOut: (text: string) => {
        out += text;
      },
      writeErr: (text: string) => {
        err += text;
      },
    },
    read: () => ({ out, err }),
  };
}
function inspect(cwd: string, code = 0) {
  const { io, read } = output();
  const exit = runDoctor({ cwd, json: true }, io);
  const { out, err } = read();
  expect(err).toBe("");
  expect(exit, out).toBe(code);
  expect(out.trim().split("\n")).toHaveLength(1);
  const envelope = JSON.parse(out);
  expect(envelope).toMatchObject({
    schemaVersion: 1,
    command: "doctor",
    status: code ? "error" : "success",
  });
  return envelope.data;
}
function executable(dir: string, name: string, script: string) {
  writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}

describe("epsylon doctor (#217)", () => {
  it("checks a healthy app with no manifest, writes nothing and never starts a package manager or project script", async () => {
    const cwd = app({
      scripts: { build: "touch executed && next build", postinstall: "touch executed" },
    });
    writeFileSync(join(cwd, "next.config.js"), 'module.exports = { output: "standalone" };');
    const bin = directory();
    executable(bin, "npm", `echo started > '${cwd}/started'`);
    executable(bin, "git", "exit 0");
    executable(bin, "docker", '[ "$*" = "compose version --short" ]');
    vi.stubEnv("PATH", bin);
    const before = readdirSync(cwd);
    const { io, read } = output();
    await buildProgram(io).parseAsync(["doctor", "--cwd", cwd, "--json"], { from: "user" });
    expect(process.exitCode).toBe(0);
    const { checks, toolchain, readiness } = JSON.parse(read().out).data;
    expect(readiness).toMatchObject({
      status: "partial",
      nextAction: expect.stringContaining("epsylon init"),
    });
    expect(readiness.groups.map((g: { id: string }) => g.id)).toEqual([
      "configuration",
      "dependencies",
      "environment",
      "migrations",
      "image-build",
      "application-health",
    ]);
    expect(readiness.groups.slice(-2)).toMatchObject([
      { status: "unknown" },
      { status: "unknown" },
    ]);
    expect(checks.map((c: { id: string }) => c.id)).toEqual([
      "node",
      "git",
      "docker",
      "compose",
      "workspace",
      "package-manager",
      "lockfile",
      "next-config",
      "build-inputs",
      "migrations",
    ]);
    expect(checks.every((c: { status: string }) => c.status === "pass")).toBe(true);
    expect(toolchain).toMatchObject({ manager: "npm", metadata: { status: "matching" } });
    expect(readdirSync(cwd)).toEqual(before);
  });
  it("explains missing local tools, skips Compose and ignores project executables", () => {
    const cwd = app();
    mkdirSync(join(cwd, "bin"));
    for (const name of ["git", "docker", "npm"])
      executable(join(cwd, "bin"), name, `echo started > '${cwd}/started'`);
    writeFileSync(join(cwd, ".npmrc"), "");
    const before = readdirSync(cwd);
    vi.stubEnv("PATH", join(cwd, "bin"));
    const { io, read } = output();
    expect(runDoctor({ cwd }, io)).toBe(0);
    expect(read().out).toContain("[warning] git (deploy)");
    expect(read().out).toContain("Deployment readiness (local) — partial");
    expect(read().out).toContain("Application health [unknown]");
    expect(read().out).toContain("epsylon fix");
    expect(read().out).toContain("[warning] docker (local build)");
    expect(read().out).toContain("[skipped] compose (local preview)");
    expect(read().out).toContain("[warning] package-manager (local install)");
    expect(readdirSync(cwd)).toEqual(before);
  });
  it("separates a missing plugin from Docker and hides probe output", () => {
    const bin = directory();
    executable(bin, "docker", "echo secret-value >&2; exit 1");
    vi.stubEnv("PATH", bin);
    const data = inspect(app());
    expect(data.checks).toContainEqual(
      expect.objectContaining({ id: "compose", status: "warning" }),
    );
    expect(JSON.stringify(data)).not.toContain("secret-value");
  });
  it("directs workspace callers to the app and checks the root lockfile there", () => {
    const cwd = directory();
    cpSync("test/e2e/pnpm-turbo", cwd, { recursive: true });
    const choice = inspect(cwd, 1);
    expect(choice.apps).toEqual(["apps/web"]);
    expect(choice.readiness).toMatchObject({
      status: "blocked",
      nextAction: expect.stringContaining("epsylon doctor --cwd apps/web"),
    });
    expect(JSON.stringify(choice)).toContain("epsylon doctor --cwd apps/web");
    const data = inspect(join(cwd, "apps/web"));
    expect(data.root).toBe("apps/web");
    expect(data.toolchain).toMatchObject({
      manager: "pnpm",
      lockfile: "pnpm-lock.yaml",
      root: "workspace root",
    });
    expect(data.checks).toContainEqual(
      expect.objectContaining({ id: "lockfile-metadata", status: "skipped" }),
    );
  });
  it("reports conflicting files, stale pins, build inputs and migration blockers without exposing literals", () => {
    const cwd = app({
      dependencies: { next: "16.5.1" },
      scripts: { build: "prisma migrate deploy && next build" },
    });
    writeFileSync(join(cwd, "bun.lock"), "");
    writeFileSync(join(cwd, "vercel.json"), JSON.stringify({ buildCommand: "echo secret-value" }));
    writeFileSync(join(cwd, "next.config.js"), "module.exports={token:process.env.API_TOKEN}");
    writeFileSync(join(cwd, ".env"), "API_TOKEN=secret-value\n");
    const data = inspect(cwd, 1);
    expect(data.toolchain).toMatchObject({ ambiguous: true, metadata: { status: "stale" } });
    expect(data.checks).toContainEqual(
      expect.objectContaining({
        id: "lockfile",
        status: "error",
        message: expect.stringContaining("npm ci --dry-run"),
      }),
    );
    expect(data.checks).toContainEqual(
      expect.objectContaining({ id: "vercel", status: "warning" }),
    );
    expect(data.buildInputs).toContainEqual(expect.objectContaining({ name: "API_TOKEN" }));
    expect(data.migrationRisks[0].kind).toBe("direct");
    expect(data.readiness.status).toBe("blocked");
    expect(data.readiness.groups[1].status).toBe("blocker");
    expect(data.readiness.groups[3].findings).toContainEqual(
      expect.objectContaining({
        status: "blocker",
        action: expect.stringContaining("epsylon fix --migrations"),
      }),
    );
    for (const group of data.readiness.groups)
      for (const finding of group.findings)
        if (finding.status !== "pass") expect(finding.action).toBeTruthy();
    expect(JSON.stringify(data)).not.toContain("secret-value");
  });
  it("honours existing manifests and flags missing lockfiles and invalid YAML without editing them", () => {
    const cwd = app();
    expect(runInit({ cwd }, output().io)).toBe(0);
    const path = join(cwd, "epsylon.yaml");
    const before = readFileSync(path, "utf8");
    rmSync(join(cwd, "package-lock.json"));
    expect(inspect(cwd, 1).toolchain.manager).toBe("npm");
    expect(readFileSync(path, "utf8")).toBe(before);
    writeFileSync(path, "[secret-value");
    const invalid = inspect(cwd, 1);
    expect(invalid.checks).toContainEqual(
      expect.objectContaining({ id: "manifest", status: "error" }),
    );
    expect(JSON.stringify(invalid)).not.toContain("secret-value");
  });
  it("flags the local Node engine, a missing build script and a stale workspace location", () => {
    const cwd = app({ engines: { node: "18" }, scripts: {} });
    expect(runInit({ cwd }, output().io)).toBe(0);
    const path = join(cwd, "epsylon.yaml");
    writeFileSync(path, readFileSync(path, "utf8").replace("root: .", "root: apps/old"));
    const data = inspect(cwd, 1);
    for (const id of ["engines", "build-script"])
      expect(data.checks).toContainEqual(expect.objectContaining({ id, status: "warning" }));
    expect(data.checks).toContainEqual(
      expect.objectContaining({ id: "workspace", status: "error" }),
    );
  });
  it("marks app checks skipped outside a Next.js project", () => {
    const data = inspect(directory(), 1);
    expect(data.checks).toContainEqual(expect.objectContaining({ id: "project", status: "error" }));
    expect(data.checks).toContainEqual(
      expect.objectContaining({ id: "migrations", status: "skipped" }),
    );
  });
});

describe("Prisma image compatibility (#237)", () => {
  function prismaApp(settings: string, from?: string, version = "6.16.0") {
    const deps = { "@prisma/client": `^${version}`, prisma: `^${version}`, next: "16.5.0" };
    const cwd = app({ dependencies: deps });
    writeFileSync(
      join(cwd, "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { dependencies: deps },
          "node_modules/next": { version: "16.5.0" },
          "node_modules/@prisma/client": { version },
          "node_modules/prisma": { version },
          "node_modules/@prisma/engines": { version },
        },
      }),
    );
    writeFileSync(
      join(cwd, "schema.prisma"),
      `generator client {
     provider="prisma-client-js"
     // binaryTargets = ["do-not-copy"]
     ${settings}
   }`,
    );
    if (from) {
      mkdirSync(join(cwd, ".epsylon"));
      writeFileSync(join(cwd, ".epsylon/Dockerfile"), from);
    }
    return cwd;
  }
  it("keeps the Prisma image conflict blocking when the supplied log shows a loader failure", () => {
    const cwd = prismaApp('binaryTargets = ["debian-openssl-1.1.x"]', "FROM node:24-bookworm");
    const buildLog = join(cwd, "engine.log");
    writeFileSync(
      buildLog,
      "node server.js\nUnable to require libquery_engine-debian.so.node\nlibssl.so.1.1: cannot open shared object file",
    );
    const { io, read } = output();
    expect(runDoctor({ cwd, buildLog, json: true }, io)).toBe(1);
    const { data } = JSON.parse(read().out);
    expect(data.prisma.findings[0]).toMatchObject({
      status: "error",
      reason: expect.stringContaining("OpenSSL 3"),
    });
    expect(data.artifactDiagnostics).toMatchObject([
      {
        stage: "runtime",
        artifact: "prisma-engine",
        cause: "native-library",
        action: expect.stringContaining("instead of retrying"),
      },
    ]);
  });
  it("reproduces Taxonomy's locked 4.13 risk without changing the MySQL provider", () => {
    const cwd = directory();
    cpSync("test/fixtures/taxonomy-prisma", cwd, { recursive: true });
    const before = readdirSync(cwd);
    const report = inspect(cwd);
    expect(report.prisma.findings[0]).toMatchObject({
      status: "warning",
      client: "4.13.0",
      cli: "4.13.0",
      engine: "4.13.0",
      lockfile: "pnpm-lock.yaml",
      generator: { binaryTargets: ["native"] },
      reason: expect.stringContaining("libssl.so.1.1"),
    });
    const { io, read } = output();
    expect(runDoctor({ cwd }, io)).toBe(0);
    for (const expected of [
      "MySQL",
      "prisma/schema.prisma",
      "pnpm-lock.yaml",
      "@prisma/client 4.13.0",
      "libssl.so.1.1",
      "OpenSSL 3",
      "regenerate",
    ])
      expect(read().out).toContain(expected);
    expect(readdirSync(cwd)).toEqual(before);
  });
  it.each([
    ["linux-musl-openssl-3.0.x", "4.7.1", "4.8.0"],
    ["linux-musl-arm64-openssl-3.0.x", "4.9.0", "4.10.0"],
  ])("checks the first CLI supporting %s", (target, old, minimum) => {
    const settings = `binaryTargets = ["${target}"]`;
    const incompatible = inspect(prismaApp(settings, undefined, old), 1);
    expect(incompatible.prisma.findings[0]).toMatchObject({
      status: "error",
      reason: expect.stringContaining(minimum),
    });
    expect(inspect(prismaApp(settings, undefined, minimum)).prisma.findings[0].status).toBe("pass");
  });
  it("uses the manifest image and the generated stage aliases", () => {
    const cwd = prismaApp('binaryTargets = ["linux-musl-openssl-3.0.x"]');
    expect(runInit({ cwd }, output().io)).toBe(0);
    const file = join(cwd, "epsylon.yaml");
    const manifest = readManifestFile(file);
    manifest.stack.nodeVersion = "24";
    writeManifestFile(file, manifest);
    const data = inspect(cwd).prisma;
    expect(data.images).toMatchObject({
      planned: "node:24-alpine",
      build: "node:24-alpine",
      runtime: "node:24-alpine",
    });
    expect(data.findings[0]).toMatchObject({ status: "pass", client: "6.16.0", engine: "6.16.0" });
  });
  it("recognises glibc and rejects an exclusively musl target there", () => {
    const base = "FROM node:22-bookworm-slim AS base\nFROM base AS builder\nFROM base AS runner";
    const good = prismaApp('binaryTargets = ["debian-openssl-3.0.x"]', base);
    expect(inspect(good).prisma.findings[0].status).toBe("pass");
    const bad = prismaApp('binaryTargets=["linux-musl-openssl-3.0.x"]', base);
    const data = inspect(bad, 1);
    expect(data.prisma.images).toMatchObject({
      source: ".epsylon/Dockerfile",
      build: "node:22-bookworm-slim",
      runtime: "node:22-bookworm-slim",
    });
    expect(data.checks).toContainEqual(
      expect.objectContaining({
        id: "prisma-engine",
        status: "error",
        message: expect.stringContaining("glibc"),
      }),
    );
  });
  it.each([
    ['binaryTargets=["debian-openssl-3.0.x"]', undefined, "error"],
    ['binaryTargets=["linux-musl"]', "FROM node:22-alpine3.20", "error"],
    ['binaryTargets=["debian-openssl-3.0.x"]', "FROM node:22-bullseye", "error"],
    ['binaryTargets=["linux-musl"]', undefined, "warning"],
    ['binaryTargets=env("PRIVATE")', undefined, "warning"],
    ['binaryTargets=["private-value"]', undefined, "warning"],
    ['engineType="client"', undefined, "pass"],
    ["", "FROM private-value AS builder\nFROM node:22-alpine AS runner", "warning"],
    ["", "FROM node:22-bookworm AS builder\nFROM node:22-alpine AS runner", "warning"],
  ])("checks %s on %s", (settings, from, status) => {
    const data = inspect(prismaApp(settings, from), status === "error" ? 1 : 0);
    expect(data.prisma.findings[0].status).toBe(status);
    expect(JSON.stringify(data)).not.toContain("private-value");
  });
  it("warns about a mismatched locked engine even when the target matches", () => {
    const cwd = prismaApp("");
    const path = join(cwd, "package-lock.json");
    const lock = JSON.parse(readFileSync(path, "utf8"));
    lock.packages["node_modules/@prisma/engines"].version = "5.19.0";
    writeFileSync(path, JSON.stringify(lock));
    expect(inspect(cwd).prisma.findings[0]).toMatchObject({
      status: "warning",
      engine: "5.19.0",
      reason: expect.stringContaining("versions differ"),
    });
  });
  it("reports missing version evidence and never prints credentials in dependency specs", () => {
    const cwd = app({
      dependencies: { next: "16.5.0", "@prisma/client": "https://private-value@example.test" },
    });
    writeFileSync(join(cwd, "schema.prisma"), 'generator client { provider="prisma-client-js" }');
    const data = inspect(cwd, 1);
    expect(data.prisma.findings[0]).toMatchObject({
      client: null,
      engine: null,
      status: "warning",
    });
    expect(JSON.stringify(data)).not.toContain("private-value");
  });
  it("follows a shared workspace client in the selected build", () => {
    const cwd = directory();
    cpSync("test/e2e/pnpm-turbo", cwd, { recursive: true });
    expect(inspect(join(cwd, "apps/web")).prisma.findings).toContainEqual(
      expect.objectContaining({
        packageFile: "packages/database/package.json",
        client: "7.8.0",
        schema: "packages/database/prisma/schema.prisma",
      }),
    );
  });
});

describe("database access phases (#238)", () => {
  function source(cwd: string, path: string, code: string) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), code);
  }
  it("keeps a missing variable guard separate from a potentially unreachable data source and never executes the script", () => {
    const cwd = app({
      scripts: { build: "npm run validate && next build", validate: "node scripts/validate.js" },
    });
    const marker = join(cwd, "executed");
    source(
      cwd,
      "scripts/validate.js",
      `if(!process.env.DATABASE_URL) throw Error("postgres://private-value");
require("node:fs").writeFileSync(${JSON.stringify(marker)}, "bad")`,
    );
    source(
      cwd,
      "app/posts/page.tsx",
      `// export const dynamic = 'force-dynamic'
function other(){noStore()}
export default async function Posts(){ return prisma.post.findMany() }`,
    );
    const data = inspect(cwd);
    expect(data.databaseAccess).toMatchObject([
      { phase: "validation", source: "scripts/validate.js:1", confidence: "confirmed" },
      {
        phase: "prerender",
        source: "app/posts/page.tsx:3",
        confidence: "possible",
        action: expect.stringContaining("isolated database"),
      },
    ]);
    expect(data.buildInputs).toHaveLength(1);
    const { io, read } = output();
    runDoctor({ cwd }, io);
    for (const text of [
      "app/posts/page.tsx:3",
      "scripts/validate.js:1",
      "request time",
      "isolated database",
    ])
      expect(read().out).toContain(text);
    expect(read().out + JSON.stringify(data)).not.toContain("private-value");
    expect(existsSync(marker)).toBe(false);
  });
  it.each([
    [
      "app/page.tsx",
      'export const dynamic = "force-dynamic"; export default () => prisma.user.findMany()',
      "runtime",
    ],
    [
      "app/page.tsx",
      "import {connection} from 'next/server'; export default async function Page(){ await connection(); return db.user.findFirst() }",
      "runtime",
    ],
    [
      "pages/index.tsx",
      'export const getServerSideProps=()=>pool.query("private-value")',
      "runtime",
    ],
    [
      "app/orders/[id]/page.tsx",
      "export async function generateStaticParams(){return prisma.order.findMany()}",
      "prerender",
    ],
    [
      "app/page.tsx",
      "import {unstable_noStore as noStore} from 'next/cache'; export default function Page(){noStore();return prisma.post.findFirst()}",
      "runtime",
    ],
    [
      "app/page.tsx",
      "import {unstable_noStore as noStore} from 'next/cache'; export default function Page(){if(flag)noStore();return prisma.post.findFirst()}",
      "prerender",
    ],
    [
      "app/page.tsx",
      "export default async function Page(){return prisma.$queryRaw`SELECT 'private-value'`}",
      "prerender",
    ],
    ["pages/index.tsx", "export const getStaticProps=()=>prisma.order.count()", "prerender"],
    ["app/page.tsx", "export default withData(async ()=> prisma.post.findMany())", "uncertain"],
    [
      "app/page.tsx",
      'export const dynamic="force-dynamic"; const items=db.select()',
      "build-query",
    ],
    [
      "app/api/a/route.ts",
      "export async function POST(){return prisma.user.create({})}",
      "runtime",
    ],
  ])("separates query timing in %s for %s", (file, code, phase) => {
    const cwd = app();
    source(cwd, file, code);
    source(cwd, ".env.example", "DATABASE_URL=postgres://private-value");
    const data = inspect(cwd);
    expect(data.databaseAccess).toMatchObject([{ source: `${file}:1`, phase }]);
    expect(JSON.stringify(data)).not.toContain("private-value");
    if (phase === "runtime" || phase === "uncertain") expect(data.buildInputs).toBeUndefined();
  });
  it("keeps the migration blocker and reports the build query independently", () => {
    const cwd = app({
      scripts: { build: "node scripts/load.js && prisma migrate deploy && next build" },
    });
    source(cwd, "scripts/load.js", "await prisma.$connect()");
    const data = inspect(cwd, 1);
    expect(data.databaseAccess).toMatchObject([
      { phase: "build-query", source: "scripts/load.js:1" },
      { phase: "migration", source: "package.json scripts.build", confidence: "confirmed" },
    ]);
    expect(data.migrationRisks[0].kind).toBe("direct");
    expect(data.checks).toContainEqual(
      expect.objectContaining({ id: "migrations", status: "error" }),
    );
  });
});

describe("shared lockfile guidance (#264)", () => {
  function preview(cwd: string) {
    const { io, read } = output();
    buildProgram(io).parse(["fix", "--cwd", cwd, "--json"], { from: "user" });
    expect(process.exitCode).toBe(0);
    const { out, err } = read();
    expect(err).toBe("");
    expect(out.trim().split("\n")).toHaveLength(1);
    expect(out).not.toContain("private-value");
    return JSON.parse(out).data;
  }

  it("reports both ixartz problems offline, keeps the approval scoped to Next.js and never runs npm", () => {
    const cwd = app();
    const path = join(cwd, "package-lock.json");
    const lock = JSON.parse(readFileSync(path, "utf8"));
    lock.packages["node_modules/next"] = {
      version: "16.4.6",
      resolved: "https://private-value@registry.invalid/pkg",
    };
    const original = JSON.stringify(lock);
    writeFileSync(path, original);
    writeFileSync(join(cwd, "bun.lock"), "private-value");
    const bin = directory();
    const marker = join(cwd, "executed");
    executable(bin, "npm", `echo started > '${marker}'`);
    vi.stubEnv("PATH", bin);
    const names = readdirSync(cwd);
    const doctor = inspect(cwd, 1);
    const fix = preview(cwd);
    expect(fix.toolchain).toEqual(doctor.toolchain);
    expect(fix.toolchain).toMatchObject({
      manager: "npm",
      ambiguous: true,
      otherLockfiles: ["bun.lock"],
      metadata: {
        status: "stale",
        pins: [{ name: "next", requested: "16.5.0", locked: "16.4.6" }],
      },
    });
    const { io, read } = output();
    buildProgram(io).parse(["fix", "--cwd", cwd], { from: "user" });
    for (const text of [read().out, JSON.stringify(doctor), fix.installWarnings.join(" ")]) {
      expect(text).toContain("Ambiguous lockfiles");
      expect(text).toContain("next requested 16.5.0, locked 16.4.6");
      expect(text).toContain("review the diff");
      expect(text).toContain("npm ci --dry-run --ignore-scripts");
      expect(text).not.toContain("private-value");
    }
    expect(readdirSync(cwd)).toEqual(names);
    expect(fix.diff).not.toContain("package-lock");
    buildProgram(output().io).parse(["fix", "--cwd", cwd, "--apply", fix.previewId], {
      from: "user",
    });
    expect(process.exitCode).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(original);
    expect(readFileSync(join(cwd, "bun.lock"), "utf8")).toBe("private-value");
    expect(existsSync(marker)).toBe(false);
  });

  it.each([
    ["^16.4.6", "16.5.0", "matching"],
    ["~16.4.6", "16.5.0", "stale"],
    [">=15 <16 || ^16.4.0", "16.5.0", "matching"],
    ["^0.2.0", "0.3.0", "stale"],
    ["^16.5.0", "16.5.0-rc.1", "stale"],
    ["^16.4.6", "https://private-value@registry.invalid/pkg", "unchecked"],
  ])("compares npm request %s with resolution %s (%s)", (requested, locked, status) => {
    const dependencies = { next: requested };
    const cwd = app({ dependencies });
    writeFileSync(
      join(cwd, "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 2,
        packages: { "": { dependencies }, "node_modules/next": { version: locked } },
      }),
    );
    const tool = inspect(cwd, status === "stale" ? 1 : 0).toolchain;
    expect(tool.metadata.status).toBe(status);
    expect(preview(cwd).toolchain).toEqual(tool);
    expect(JSON.stringify(tool)).not.toContain("private-value");
  });

  it("checks only the workspace root and selected pnpm importer, even with other lockfiles", () => {
    const root = directory();
    const cwd = join(root, "apps/web");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: [apps/*]\n");
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ packageManager: "pnpm@10.33.0", devDependencies: { turbo: "^2" } }),
    );
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({ name: "web", dependencies: { next: "^16.5.0" } }),
    );
    writeFileSync(join(cwd, "package-lock.json"), "private-value");
    writeFileSync(join(root, "yarn.lock"), "private-value");
    const path = join(root, "pnpm-lock.yaml");
    const write = (turbo: string, next: string) =>
      writeFileSync(
        path,
        `lockfileVersion: '9.0'
importers:
  .:
    devDependencies:
      turbo: {specifier: ^2, version: ${turbo}}
  apps/web:
    dependencies:
      next: {specifier: ^16.5.0, version: ${next}(react@19.0.0)}
  apps/other:
    dependencies:
      next: {specifier: ^16.5.0, version: 14.0.0}
`,
      );
    write("2.1.1", "16.5.1");
    const clean = preview(cwd).toolchain;
    expect(clean).toMatchObject({
      manager: "pnpm",
      ambiguous: false,
      otherLockfiles: ["yarn.lock"],
      metadata: { status: "matching" },
    });
    expect(clean.manifests).toHaveLength(2);
    expect(inspect(cwd).toolchain).toEqual(clean);
    write("2.1.1", "16.4.6");
    const stale = preview(cwd);
    expect(inspect(cwd, 1).toolchain).toEqual(stale.toolchain);
    expect(stale.toolchain.manifests).toMatchObject([
      { file: "package.json", metadata: { status: "matching" } },
      { file: "apps/web/package.json", metadata: { status: "stale", dependencies: ["next"] } },
    ]);
    for (const msg of [
      "apps/web/package.json",
      "next requested ^16.5.0, locked 16.4.6",
      "pnpm install --frozen-lockfile",
      "pnpm install --lockfile-only",
      "review the diff",
    ])
      expect(stale.installWarnings.join(" ")).toContain(msg);
    write("1.0.0", "16.5.1");
    expect(inspect(cwd, 1).toolchain.metadata.dependencies).toEqual(["turbo"]);
  });

  it("rejects malformed pnpm YAML even if the importer can be recovered", () => {
    const cwd = app({ packageManager: "pnpm@10.33.0" });
    rmSync(join(cwd, "package-lock.json"));
    writeFileSync(
      join(cwd, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\nimporters: {.: {}}\npackages: [private-value",
    );
    const tool = inspect(cwd, 1).toolchain;
    expect(tool.metadata.status).toBe("unreadable");
    expect(preview(cwd).toolchain).toEqual(tool);
  });

  it.each([
    ["lockfileVersion: '42.0'", "unsupported-format"],
    ["lockfileVersion: '9.0'\nimporters: {}", "missing-importer"],
    [
      "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      next: {specifier: 16.5.0, version: 'https://private-value@registry.invalid'}",
      "unknown-resolution",
    ],
  ])("explains unchecked pnpm metadata without exposing input (%s)", (text, reason) => {
    const cwd = app({ packageManager: "pnpm@10.33.0" });
    rmSync(join(cwd, "package-lock.json"));
    writeFileSync(join(cwd, "pnpm-lock.yaml"), text);
    const data = inspect(cwd);
    expect(data.toolchain.metadata).toMatchObject({ status: "unchecked", reason });
    expect(JSON.stringify(data)).not.toContain("private-value");
    expect(preview(cwd).toolchain).toEqual(data.toolchain);
    expect(preview(cwd).installWarnings.join(" ")).toContain("pnpm install --frozen-lockfile");
  });
});

describe("environment phases and route review (#267, #268)", () => {
  function source(cwd: string, file: string, content: string) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), content);
  }
  function preview(cwd: string, json = true) {
    const { io, read } = output();
    buildProgram(io).parse(["fix", "--cwd", cwd, ...(json ? ["--json"] : [])], { from: "user" });
    expect(process.exitCode).toBe(0);
    const { out, err } = read();
    expect(err).toBe("");
    expect(out).not.toContain("private-value");
    return json ? JSON.parse(out).data : out;
  }
  function input(data: ReturnType<typeof inspect>, name: string) {
    expect(JSON.stringify(data)).not.toContain("private-value");
    return data.environmentInputs.find((v: { name: string }) => v.name === name);
  }

  it("checks only schema-backed public formats in the selected workspace and explicit file", () => {
    const root = directory();
    cpSync("test/e2e/pnpm-turbo", root, { recursive: true });
    const cwd = join(root, "apps/web");
    source(
      cwd,
      "env.ts",
      `createEnv({
      server: { TOKEN:z.enum(["true","false"]) },
      client: { NEXT_PUBLIC_SITE:cookieDomainSchema.optional() }
    });`,
    );
    source(
      root,
      "packages/shared/build.js",
      'z.object({NEXT_PUBLIC_SWITCH:z.enum(["false","true"])}).parse(process.env)',
    );
    source(root, "apps/other/env.ts", "createEnv({client:{NEXT_PUBLIC_OTHER:cookieDomainSchema}})");
    source(
      cwd,
      "next.config.ts",
      'export default {output: process.env.NEXT_PUBLIC_SWITCH === "true" ? "standalone": undefined}',
    );
    const file = join(directory(), "public.env");
    const run = (text: string, json = true) => {
      writeFileSync(file, `${text}\nTOKEN=private-value`);
      const { io, read } = output();
      buildProgram(io).parse(
        ["doctor", "--cwd", cwd, "--env-file", file, ...(json ? ["--json"] : [])],
        { from: "user" },
      );
      expect(process.exitCode).toBe(0);
      const { out, err } = read();
      expect(err).toBe("");
      expect(out).not.toContain("private-value");
      return json ? JSON.parse(out).data.publicBuildInputs : out;
    };
    vi.stubEnv("NEXT_PUBLIC_SWITCH", "true");
    const bad = "NEXT_PUBLIC_SITE=https://private-value.test\nNEXT_PUBLIC_SWITCH=private-value";
    expect(run(bad)).toMatchObject([
      { name: "NEXT_PUBLIC_SITE", root: "apps/web", status: "invalid", sources: ["env.ts:3"] },
      {
        name: "NEXT_PUBLIC_SWITCH",
        root: "apps/web",
        status: "invalid",
        sources: expect.arrayContaining(["packages/shared/build.js:1"]),
      },
    ]);
    const human = run(bad, false);
    expect(human).toContain("apps/web / NEXT_PUBLIC_SITE");
    expect(human).toContain("invalid in --env-file");
    expect(human).toContain("without protocol");
    for (const host of ["-a.example", "a-.example", `${"a".repeat(64)}.example`, "127.0.0.1"]) {
      expect(run(`NEXT_PUBLIC_SITE=${host}\nNEXT_PUBLIC_SWITCH=TRUE`)).toMatchObject([
        { status: "invalid" },
        { status: "invalid" },
      ]);
    }
    expect(run("NEXT_PUBLIC_SITE=")).toMatchObject([{ status: "missing" }, { status: "missing" }]);
    expect(run("NEXT_PUBLIC_SITE=.private-value.test\nNEXT_PUBLIC_SWITCH=false")).toMatchObject([
      { status: "matches" },
      { status: "matches" },
    ]);
    expect(inspect(cwd).publicBuildInputs).toBeUndefined();
    expect(existsSync(join(cwd, "epsylon.yaml"))).toBe(false);
  });

  it("keeps conflicting schemas and comparisons manual and rejects unreadable input safely", () => {
    const cwd = app();
    source(
      cwd,
      "env.ts",
      `createEnv({client:{NEXT_PUBLIC_SITE:cookieDomainSchema}});
      new URL(process.env.NEXT_PUBLIC_SITE);
      const flag=process.env.NEXT_PUBLIC_FLAG==="true";`,
    );
    const envFile = join(directory(), "values");
    writeFileSync(envFile, "NEXT_PUBLIC_SITE=private-value");
    const result = output();
    expect(runDoctor({ cwd, envFile, json: true }, result.io)).toBe(0);
    expect(JSON.parse(result.read().out).data.publicBuildInputs).toMatchObject([
      { name: "NEXT_PUBLIC_FLAG", status: "manual" },
      { name: "NEXT_PUBLIC_SITE", status: "manual" },
    ]);
    writeFileSync(envFile, "private-value");
    const invalid = output();
    expect(runDoctor({ cwd, envFile, json: true }, invalid.io)).toBe(1);
    expect(invalid.read().out).toContain("Cannot read or parse --env-file");
    expect(invalid.read().out).not.toContain("private-value");
  });

  it("skips blocked public names and leaves private build approvals unchanged", () => {
    const cwd = app();
    source(
      cwd,
      "env.ts",
      `createEnv({client:{NEXT_PUBLIC_SITE:cookieDomainSchema},server:{TOKEN:z.enum(["true","false"])}});
      export const keys=[process.env.NEXT_PUBLIC_SITE,process.env.TOKEN];`,
    );
    expect(runInit({ cwd }, output().io)).toBe(0);
    const path = join(cwd, "epsylon.yaml");
    const doc = readManifestFile(path);
    for (const variable of doc.environment.variables) {
      variable.secret = true;
      if (variable.name === "TOKEN") variable.build = true;
    }
    writeManifestFile(path, doc);
    const before = readFileSync(path, "utf8");
    const envFile = join(directory(), "values");
    writeFileSync(envFile, "NEXT_PUBLIC_SITE=private-value\nTOKEN=private-value");
    const { io, read } = output();
    expect(runDoctor({ cwd, envFile, json: true }, io)).toBe(0);
    const data = JSON.parse(read().out).data;
    expect(data.publicBuildInputs).toEqual([]);
    expect(input(data, "NEXT_PUBLIC_SITE").delivery).toBe("blocked");
    expect(input(data, "TOKEN").delivery).toBe("build-secret");
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("explains Rallly's public switch and domain, validation shapes and unknown accesses without reading values", () => {
    const cwd = app();
    source(
      cwd,
      "next.config.ts",
      `export default {output: process.env.NEXT_PUBLIC_SELF_HOSTED === "true" ? "standalone": undefined}`,
    );
    source(
      cwd,
      "src/env.ts",
      `export const env=createEnv({
        server:{SECRET_PASSWORD:z.string().min(32),DATABASE_URL:z.url(), CONTACT:z.string().email().optional(),DOKPLOY_API_KEY:z.string()},
        client:{NEXT_PUBLIC_COOKIE_DOMAIN:cookieDomainSchema.optional(), NEXT_PUBLIC_SELF_HOSTED:z.enum(["true","false"]).optional()},
        runtimeEnv:{SECRET_PASSWORD:process.env.SECRET_PASSWORD,NEXT_PUBLIC_COOKIE_DOMAIN:process.env.NEXT_PUBLIC_COOKIE_DOMAIN || "private-value"}
      });`,
    );
    source(cwd, "src/dynamic.ts", 'const x=process.env[getKey("private-value")];');
    source(cwd, ".env.example", "UNUSED=private-value");
    vi.stubEnv("SECRET_PASSWORD", "private-value");
    const data = inspect(cwd);
    expect(input(data, "NEXT_PUBLIC_SELF_HOSTED")).toMatchObject({
      phase: "build-only",
      delivery: "public-build-argument",
      action: expect.stringContaining("boolean string"),
    });
    expect(input(data, "NEXT_PUBLIC_COOKIE_DOMAIN")).toMatchObject({
      requirement: "optional",
      action: expect.stringContaining("without protocol"),
    });
    expect(input(data, "SECRET_PASSWORD")).toMatchObject({
      phase: "shared",
      requirement: "required",
      delivery: "private-runtime",
      action: expect.stringContaining("32 characters"),
    });
    expect(input(data, "DATABASE_URL").action).toContain("absolute URL");
    expect(input(data, "CONTACT").action).toContain("email address");
    expect(input(data, "DOKPLOY_API_KEY")).toBeUndefined();
    expect(input(data, "UNUSED").phase).toBe("unknown");
    expect(data.dynamicEnvironment).toEqual(["src/dynamic.ts:1"]);
    const { io, read } = output();
    runDoctor({ cwd }, io);
    expect(read().out).toContain("NEXT_PUBLIC_COOKIE_DOMAIN");
    expect(read().out).toContain("Dynamic environment access");
    expect(read().out).not.toContain("private-value");
  });

  it("keeps Umami's early-exit build checks separate from the runtime instrumentation guard", () => {
    const cwd = app({
      scripts: {
        build: "npm-run-all check:env check:db && next build",
        "check:env": "node scripts/check-env.js",
        "check:db": "node scripts/check-db.js",
      },
    });
    source(
      cwd,
      "scripts/check-env.js",
      'if(!process.env.SKIP_DB_CHECK && !process.env.DATABASE_TYPE) checkMissing(["DATABASE_URL"]);',
    );
    source(
      cwd,
      "scripts/check-db.js",
      "if(process.env.SKIP_DB_CHECK){process.exit(0)}\nconst url=new URL(process.env.DATABASE_URL)",
    );
    source(
      cwd,
      "src/instrumentation.ts",
      `import { getAppSecret } from "./lib/app-secret";
export function register(){ if(process.env.NEXT_PHASE !== PHASE_PRODUCTION_BUILD)getAppSecret(); }`,
    );
    source(
      cwd,
      "src/lib/app-secret.ts",
      `export function getAppSecret(){
const value=process.env.APP_SECRET;
if(!value?.trim()||value.trim()==="private-value")throw Error("private-value");
return value;
}`,
    );
    const data = inspect(cwd);
    expect(input(data, "APP_SECRET")).toMatchObject({
      phase: "runtime-only",
      requirement: "required",
      delivery: "private-runtime",
      action: expect.stringContaining("non-blank"),
    });
    expect(input(data, "DATABASE_URL")).toMatchObject({
      phase: "build-only",
      requirement: "conditional",
      action: expect.stringContaining("absolute URL"),
    });
    expect(data.buildInputs.some((v: { name: string }) => v.name === "APP_SECRET")).toBe(false);
  });

  it("recognises module initializers and failing HTTP guards without treating success as validation", () => {
    const cwd = app();
    source(
      cwd,
      "lib/prisma.ts",
      `
      function getClient(){return process.env.DATABASE_URL}
      const client = globalThis.client || getClient();`,
    );
    source(
      cwd,
      "app/api/control/route.ts",
      `
      export function POST(){
        const value = process.env.CONTROL_SECRET;
        if(!value?.trim()) return new Response(null,{status:503});
        if(!process.env.BANNER) return new Response(null,{status:200});
        if(!process.env.POSTGRES_URL) throw Error("private-value");
      }`,
    );
    const data = inspect(cwd);
    expect(input(data, "DATABASE_URL").phase).toBe("shared");
    expect(input(data, "CONTROL_SECRET")).toMatchObject({
      phase: "runtime-only",
      requirement: "required",
      delivery: "private-runtime",
    });
    expect(input(data, "BANNER").requirement).not.toBe("required");
    expect(preview(cwd).databaseAccess).toMatchObject([
      { route: "/api/control", kind: "validation", phase: "runtime" },
    ]);
  });

  it("associates a Prisma datasource only with matching query evidence", () => {
    const cwd = app();
    source(
      cwd,
      "prisma/schema.prisma",
      `datasource db {
      provider = "postgresql"
      url = env("DATABASE_URL")
    }`,
    );
    source(
      cwd,
      "app/page.tsx",
      'export default function Page(){return pool.query("private-value")}',
    );
    source(cwd, "app/api/items/route.ts", "export function POST(){return prisma.item.findMany()}");
    const data = inspect(cwd);
    expect(input(data, "DATABASE_URL")).toMatchObject({
      phase: "runtime-only",
      requirement: "conditional",
    });
  });

  it("preserves reviewed public, private and shared settings across updates", () => {
    const cwd = app({ scripts: { build: "node scripts/check.js && next build" } });
    source(cwd, "scripts/check.js", 'if(!process.env.SHARED)throw Error("private-value");');
    source(
      cwd,
      "app/api/status/route.ts",
      `export async function GET(){return [process.env.SHARED, process.env.TOKEN ?? "private-value", process.env.NEXT_PUBLIC_KEY]}`,
    );
    expect(runInit({ cwd }, output().io)).toBe(0);
    const path = join(cwd, "epsylon.yaml");
    const doc = readManifestFile(path);
    for (const v of doc.environment.variables) {
      if (v.name === "SHARED") {
        v.build = true;
        v.secret = true;
      }
      if (v.name === "NEXT_PUBLIC_KEY") v.secret = true;
    }
    writeManifestFile(path, doc);
    expect(runInit({ cwd, update: true }, output().io)).toBe(0);
    const data = inspect(cwd);
    expect(input(data, "SHARED")).toMatchObject({
      phase: "shared",
      delivery: "build-secret",
      evidence: expect.arrayContaining([
        expect.objectContaining({ source: "scripts/check.js:1" }),
        expect.objectContaining({ source: "app/api/status/route.ts:1" }),
      ]),
    });
    expect(input(data, "NEXT_PUBLIC_KEY").delivery).toBe("blocked");
    expect(input(data, "TOKEN")).toMatchObject({
      phase: "runtime-only",
      requirement: "optional",
      delivery: "private-runtime",
    });
    expect(readManifestFile(path).environment.variables).toEqual(doc.environment.variables);
  });

  it("includes built workspace dependencies without importing unrelated apps or changing the manifest", () => {
    const root = directory();
    cpSync("test/e2e/pnpm-turbo", root, { recursive: true });
    const cwd = join(root, "apps/web");
    source(
      root,
      "packages/shared/build.js",
      'const schema=z.object({BUILD_URL:z.string().url(),ENUM:z.enum(["private-value"])}); schema.parse(process.env);',
    );
    source(root, "apps/other/package.json", '{"name":"unrelated"}');
    source(root, "apps/other/page.ts", "export default process.env.UNRELATED");
    const data = inspect(cwd);
    expect(input(data, "BUILD_URL")).toMatchObject({
      phase: "build-only",
      requirement: "required",
      settings: null,
      action: expect.stringContaining("Missing"),
      evidence: [expect.objectContaining({ source: "packages/shared/build.js:1" })],
    });
    expect(input(data, "UNRELATED")).toBeUndefined();
    expect(existsSync(join(cwd, "epsylon.yaml"))).toBe(false);
  });

  it("links SaaS pricing to Stripe, keeping module validation and client construction separate from queries", () => {
    const cwd = app();
    const file = "app/(dashboard)/pricing/page.tsx";
    source(
      cwd,
      file,
      `import {getPrices as prices} from "@/lib/payments/stripe";
export const revalidate=3600;
export default async function Page(){return prices()}`,
    );
    source(
      cwd,
      "lib/payments/stripe.ts",
      `import {other} from "../db";
const stripe=new Stripe(process.env.STRIPE_SECRET_KEY!);
export const getPrices=async()=>stripe.prices.list({key:"private-value"});`,
    );
    source(
      cwd,
      "lib/db/index.ts",
      `if(!process.env.POSTGRES_URL)throw Error("private-value");
export const client=postgres(process.env.POSTGRES_URL);
export function other(){return db.user.findMany()}`,
    );
    const data = inspect(cwd);
    expect(input(data, "POSTGRES_URL")).toMatchObject({ phase: "shared", requirement: "required" });
    expect(input(data, "STRIPE_SECRET_KEY")).toMatchObject({
      phase: "shared",
      delivery: "private-runtime",
    });
    const report = preview(cwd);
    expect(report.databaseAccess).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "external-request",
          phase: "prerender",
          route: "/pricing",
          source: "lib/payments/stripe.ts:3",
          via: `${file}:3`,
        }),
        expect.objectContaining({ kind: "validation", phase: "collection", route: "/pricing" }),
        expect.objectContaining({ kind: "client", phase: "collection", route: "/pricing" }),
      ]),
    );
    expect(report.databaseAccess.some((a: { kind: string }) => a.kind === "query")).toBe(false);
    expect(preview(cwd, false)).toContain("Stripe pricing API");
    expect(report.diff).not.toContain("stripe");
  });

  it("reports Prisma reads per route and offers only manual rendering advice", () => {
    const cwd = app();
    source(
      cwd,
      "app/page.tsx",
      `import {unstable_noStore as noStore} from "next/cache";export default function Home(){noStore();return prisma.user.findMany()}`,
    );
    source(
      cwd,
      "app/posts/page.tsx",
      `export default function Posts(){return prisma.post.findMany()}`,
    );
    source(cwd, "next.config.mjs", 'export default {output:"standalone"}');
    const before = readFileSync(join(cwd, "app/posts/page.tsx"), "utf8");
    const review = preview(cwd);
    expect(review.action).toBe("unchanged");
    expect(review.previewId).toBeUndefined();
    expect(review.databaseAccess).toEqual(inspect(cwd).databaseAccess);
    expect(review.databaseAccess).toMatchObject([
      { route: "/", phase: "runtime", kind: "query" },
      { route: "/posts", phase: "prerender", confidence: "possible", kind: "query" },
    ]);
    for (const hint of [
      "connection()",
      "caching",
      "static export",
      "runtime",
      "isolated database",
      "Never connect production",
    ])
      expect(review.databaseAccess[1].action).toContain(hint);
    expect(readFileSync(join(cwd, "app/posts/page.tsx"), "utf8")).toBe(before);
  });

  it("keeps conditional imports uncertain and does not infer a read from a static page", () => {
    const cwd = app();
    source(
      cwd,
      "app/page.tsx",
      `import type { User } from "@/lib/db"; export default () => "prisma.user.findMany()"`,
    );
    source(cwd, "lib/db.ts", "export const rows=prisma.user.findMany()");
    expect(preview(cwd).databaseAccess).toBeUndefined();
    source(
      cwd,
      "app/products/page.tsx",
      `export default async function Page(){if(flag)await import("../../lib/db");return null}`,
    );
    expect(preview(cwd).databaseAccess).toMatchObject([
      { route: "/products", kind: "conditional-import", phase: "uncertain" },
    ]);
    source(cwd, "next.config.mjs", 'export default {output:"export"}');
    const data = preview(cwd);
    expect(data.action).toBe("manual");
    expect(data.previewId).toBeUndefined();
  });

  it("distinguishes import effects from default helper calls and groups the repeated guidance", () => {
    const cwd = app();
    source(cwd, "lib/setup.ts", "z.object({ DATABASE_URL: z.string().url() }).parse(process.env);");
    source(cwd, "lib/posts.ts", "export default function read(){ return prisma.post.findMany() }");
    for (const route of ["blog", "posts"])
      source(
        cwd,
        `app/${route}/page.tsx`,
        `import "../../lib/setup";
      import load from "../../lib/posts";
      export default function Page(){ return load() }`,
      );
    const review = preview(cwd);
    for (const route of ["/blog", "/posts"]) {
      expect(review.databaseAccess).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            route,
            phase: "collection",
            kind: "validation",
            via: `app${route}/page.tsx`,
          }),
          expect.objectContaining({
            route,
            phase: "prerender",
            kind: "query",
            source: "lib/posts.ts:1",
          }),
        ]),
      );
    }
    const text = preview(cwd, false);
    expect(text.match(/schema validation alone/g)).toHaveLength(1);
    expect(text).toContain("/blog");
    expect(text).toContain("/posts");
  });

  it("resolves an explicit helper call but never reads SQL literals", () => {
    const cwd = app();
    source(
      cwd,
      "pages/items/index.ts",
      `import {items} from "../../lib/db";export async function getServerSideProps(){return items()}`,
    );
    source(cwd, "lib/db.ts", `export function items(){return pool.query("private-value")}`);
    expect(preview(cwd).databaseAccess).toMatchObject([
      {
        route: "/items",
        source: "lib/db.ts:1",
        via: "pages/items/index.ts:1",
        kind: "query",
        phase: "runtime",
      },
    ]);
  });
});
