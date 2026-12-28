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
    const { checks, toolchain } = JSON.parse(read().out).data;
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
