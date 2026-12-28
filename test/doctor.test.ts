import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runDoctor } from "../src/commands/doctor.js";
import { runInit } from "../src/commands/init.js";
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
