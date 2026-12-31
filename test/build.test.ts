import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBuild } from "../src/commands/build.js";
import { runInit } from "../src/commands/init.js";
import { generateDockerFiles } from "../src/generators/docker.js";
import type { DockerRun } from "../src/local/docker.js";
import { readManifestFile, writeManifestFile } from "../src/manifest/document.js";

vi.mock("node:timers/promises", () => ({
  setTimeout: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
}));

const temp: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const path of temp.splice(0)) rmSync(path, { recursive: true, force: true });
});

function project(postgres = true, workspace = false) {
  const root = mkdtempSync(join(tmpdir(), "epsylon-build-"));
  temp.push(root);
  const cwd = workspace ? join(root, "apps", "web") : root;
  mkdirSync(join(cwd, ".epsylon"), { recursive: true });
  if (workspace) {
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: ['apps/*']");
    writeFileSync(join(root, "package.json"), '{"private":true,"packageManager":"pnpm@10.33.0"}');
  }
  writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'");
  writeFileSync(join(cwd, "package.json"), '{"name":"web","dependencies":{"next":"16.0.0"}}');
  expect(
    runInit(
      { cwd, target: workspace ? "dokploy" : "coolify" },
      { writeOut: () => {}, writeErr: () => {} },
    ),
  ).toBe(0);
  const path = join(cwd, "epsylon.yaml");
  const m = readManifestFile(path);
  m.database = {
    postgres: {
      detected: postgres,
      major: 18,
      hints: { envVarNames: postgres ? ["PGHOST", "DIRECT_URL"] : [] },
    },
    migrations: postgres ? "prisma" : null,
  };
  m.environment.variables = [
    { name: "NEXT_PUBLIC_URL", secret: false, required: true },
    { name: "BUILD_TOKEN", build: true, secret: true, required: false },
    { name: "WEB_TOKEN", secret: true, required: true },
  ];
  writeManifestFile(path, m);
  for (const file of generateDockerFiles(m))
    writeFileSync(join(cwd, file.relativePath), file.contents);
  return { root, cwd };
}

const env = {
  NEXT_PUBLIC_URL: "public-site",
  BUILD_TOKEN: "private-build-value",
  WEB_TOKEN: "private-runtime-value",
  DOKPLOY_API_KEY: "private-host-value",
};

function engine(failure = "", abort?: AbortController) {
  const calls: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const resources = new Map<string, string>([["existing", "e".repeat(64)]]);
  const create = (name: string) => {
    const id = (resources.size + 1).toString().repeat(64);
    resources.set(name, id);
    return id;
  };
  const run: DockerRun = async (args, env, signal) => {
    calls.push({ args, env });
    const result = (out = "", ok = true) => ({
      ok,
      out,
      log: "private-log-value ERR_PNPM_OUTDATED_LOCKFILE",
    });
    const [cmd, sub] = args;
    const value = (flag: string) => args[args.indexOf(flag) + 1] ?? "";
    if (cmd === "context") {
      if (failure === "missing") throw new Error("private-spawn-value");
      return result(failure === "remote" ? "ssh://private-host" : "unix:///var/run/docker.sock");
    }
    if (cmd === "version") return result("29", failure !== "daemon");
    if (cmd === "build") {
      if (failure === "build") return result("private-build-value", false);
      create(value("--tag"));
    }
    if (cmd === "image" && sub === "inspect") return result(`sha256:${"c".repeat(64)}`);
    if (cmd === "network" && sub === "create")
      return result(create(args.at(-1) ?? ""), failure !== "database");
    if (cmd === "run") {
      const name = value("--name");
      const id = create(name);
      if (name.endsWith("-app")) {
        abort?.abort();
        if (failure === "timeout")
          await new Promise((resolve) => signal.addEventListener("abort", resolve));
        if (failure === "startup") return result("", false);
      }
      return result(id);
    }
    if (cmd === "wait") return result(failure === "migration" ? "1" : "0");
    if (cmd === "container" && sub === "inspect")
      return result(failure === "exit" ? "false" : "true");
    if (cmd === "exec" && args.includes("node")) return result(failure === "probe" ? "503" : "204");
    if (sub === "ls") {
      if (cmd === "image")
        return result([...resources.keys()].filter((name) => name.includes(":")).join("\n"));
      return result([...resources].map(([name, id]) => `${name} ${id}`).join("\n"));
    }
    if (sub === "rm") {
      if (failure === "cleanup" && cmd === "network") return result("", false);
      for (const [name, id] of resources)
        if (args.at(-1) === (cmd === "image" ? name : id)) resources.delete(name);
    }
    return result();
  };
  return { run, calls, resources };
}

async function invoke(
  cwd: string,
  docker: ReturnType<typeof engine>,
  options: Parameters<typeof runBuild>[0] = {},
  inputs: NodeJS.ProcessEnv = env,
  controller = new AbortController(),
) {
  let out = "",
    err = "";
  const code = await runBuild(
    { cwd, json: true, ...options },
    {
      writeOut: (s) => {
        out += s;
      },
      writeErr: (s) => {
        err += s;
      },
    },
    { env: inputs, run: docker.run, signal: controller.signal },
  );
  expect(err).toBe("");
  expect(out.trim().split("\n")).toHaveLength(1);
  expect(out + JSON.stringify(docker.calls.map((call) => call.args))).not.toMatch(
    /private-|public-site|postgres:\/\//,
  );
  const { status, data, errors, command } = JSON.parse(out);
  expect(command).toBe("build");
  expect(code).toBe(status === "success" ? 0 : 1);
  return { data, errors, status };
}

describe("epsylon build", () => {
  it("reports a missing Docker executable without echoing the shell or spawn error", async () => {
    const { cwd } = project();
    let err = "";
    const code = await runBuild(
      { cwd },
      {
        writeOut: () => {},
        writeErr: (s) => {
          err += s;
        },
      },
      { env: { ...env, PATH: join(cwd, "empty-bin") } },
    );
    expect(code).toBe(1);
    expect(err).toContain("CLI is on PATH");
    expect(err).not.toMatch(/private-|ENOENT|empty-bin/);
  });
  it("rejects a build input that could redirect Docker to an external builder", async () => {
    const { cwd } = project();
    const path = join(cwd, "epsylon.yaml");
    const manifest = readManifestFile(path);
    manifest.environment.variables.push({
      name: "BUILDKIT_HOST",
      build: true,
      secret: true,
      required: true,
    });
    writeManifestFile(path, manifest);
    for (const file of generateDockerFiles(manifest))
      writeFileSync(join(cwd, file.relativePath), file.contents);
    const docker = engine();
    const { errors } = await invoke(cwd, docker, {}, { ...env, BUILDKIT_HOST: "private-target" });
    expect(errors[0].code).toBe("INPUT_INVALID");
    expect(docker.calls).toHaveLength(0);
  });
  it("only sends build arguments and opted-in secrets, retaining a uniquely tagged runner", async () => {
    const { cwd } = project();
    const docker = engine();
    const file = join(cwd, ".env.local");
    writeFileSync(file, "BUILD_TOKEN=private-file-value\nNEXT_PUBLIC_URL=ignored\n");
    const { data, status } = await invoke(
      cwd,
      docker,
      { envFile: file },
      { NEXT_PUBLIC_URL: "public-site", DATABASE_URL: "private-db-value" },
    );
    expect(status).toBe("success");
    expect(data.remove).toBe(`docker image rm ${data.image.tag}`);
    expect(data.elapsedMs).toBeGreaterThanOrEqual(0);
    expect([...docker.resources.keys()]).toEqual(["existing", data.image.tag]);
    const build = docker.calls.find((c) => c.args[0] === "build");
    expect(build?.args).toEqual(
      expect.arrayContaining([
        "--build-arg",
        "NEXT_PUBLIC_URL",
        "EPSYLON_BUILD_ID",
        "--secret",
        "id=BUILD_TOKEN,env=BUILD_TOKEN",
        cwd,
      ]),
    );
    expect(build?.env).toMatchObject({
      BUILD_TOKEN: "private-file-value",
      NEXT_PUBLIC_URL: "public-site",
      DOCKER_BUILDKIT: "1",
    });
    expect(build?.env).not.toHaveProperty("DATABASE_URL");
    expect(docker.calls.some((c) => c.args[0] === "run")).toBe(false);
  });

  it.each(["missing", "daemon", "remote", "build"])("sanitizes %s failures", async (failure) => {
    const docker = engine(failure);
    const { errors } = await invoke(project().cwd, docker);
    expect(errors[0].code).toBe(
      failure === "build"
        ? "BUILD_FAILED"
        : failure === "remote"
          ? "DOCKER_REMOTE"
          : "DOCKER_UNAVAILABLE",
    );
    if (failure === "build") expect(errors[0].message).toContain("lockfile");
    expect([...docker.resources.keys()]).toEqual(["existing"]);
  });

  it.each(["missing", "stale", "linked", "workspace", "migration", "lockfile"])(
    "blocks %s plans before Docker",
    async (problem) => {
      const { cwd, root } = project(true, true);
      const path = join(cwd, ".epsylon/Dockerfile");
      if (problem === "missing") unlinkSync(path);
      if (problem === "stale")
        writeFileSync(join(cwd, ".epsylon/docker-compose.yml"), "private-plan-value");
      if (problem === "linked") {
        unlinkSync(path);
        symlinkSync(join(root, "package.json"), path);
      }
      if (problem === "lockfile") unlinkSync(join(root, "pnpm-lock.yaml"));
      if (problem === "workspace") unlinkSync(join(root, "pnpm-workspace.yaml"));
      if (problem === "migration")
        writeFileSync(
          join(cwd, "package.json"),
          '{"scripts":{"build":"prisma migrate deploy && next build"}}',
        );
      const docker = engine();
      const { errors } = await invoke(cwd, docker);
      expect(errors[0].message).toContain("epsylon plan");
      expect(docker.calls).toHaveLength(0);
    },
  );

  it("checks required inputs by phase and validates flags", async () => {
    const { cwd } = project();
    const docker = engine();
    expect((await invoke(cwd, docker, {}, {})).errors[0].message).toContain("BUILD_TOKEN");
    expect(
      (await invoke(cwd, docker, { smoke: true }, { ...env, WEB_TOKEN: "" })).errors[0].message,
    ).toContain("WEB_TOKEN");
    for (const flags of [
      { timeout: "0" },
      { expectStatus: "200" },
      { smoke: true, probePath: "//private-host" },
      { smoke: true, expectStatus: "100" },
      { envFile: join(cwd, "package.json") },
    ]) {
      expect((await invoke(cwd, docker, flags)).errors[0].code).toBe("INPUT_INVALID");
    }
    expect(docker.calls).toHaveLength(0);
  });
});

describe("isolated smoke", () => {
  it.each([true, false])(
    "rejects external targets in either source, postgres=%s",
    async (postgres) => {
      const { cwd } = project(postgres);
      const docker = engine();
      const envFile = join(cwd, ".env");
      writeFileSync(envFile, "DIRECT_URL=private-url");
      expect((await invoke(cwd, docker, { smoke: true, envFile })).errors[0].code).toBe(
        "EXTERNAL_DATABASE",
      );
      for (const values of [
        { PGHOST: "private-host" },
        { DATABASE_URL: "private-db" },
        { OTHER: "postgres://private-host" },
      ])
        expect(
          (await invoke(cwd, docker, { smoke: true }, { ...env, ...values })).errors[0].code,
        ).toBe("EXTERNAL_DATABASE");
      expect(docker.calls).toHaveLength(0);
    },
  );

  it.each([true, false])(
    "uses the workspace root, reviewed job and private runtime, postgres=%s",
    async (postgres) => {
      const { cwd, root } = project(postgres, true);
      const docker = engine();
      const { data, status } = await invoke(cwd, docker, {
        smoke: true,
        probePath: "/ready",
        expectStatus: "200,204",
      });
      expect(status).toBe("success");
      expect(data.probe).toEqual({ path: "/ready", status: 204, expectedStatuses: [200, 204] });
      const builds = docker.calls.filter((c) => c.args[0] === "build");
      expect(builds[0]?.args.at(-1)).toBe(root);
      expect(builds[0]?.args).toContain(join(cwd, ".epsylon/Dockerfile"));
      expect(builds).toHaveLength(postgres ? 2 : 1);
      const runs = docker.calls.filter((c) => c.args[0] === "run");
      expect(runs).toHaveLength(postgres ? 3 : 1);
      expect(runs.at(-1)?.env.WEB_TOKEN).toBe(env.WEB_TOKEN);
      expect(docker.calls.some((c) => c.env.DOKPLOY_API_KEY || c.args.includes("--publish"))).toBe(
        false,
      );
      if (postgres) {
        expect(runs[0]?.args).toContain("postgres:18-alpine");
        expect(runs[1]?.env.WEB_TOKEN).toBeUndefined();
        expect(runs[1]?.env.DATABASE_URL).toMatch(/@database:5432\/epsylon$/);
        expect(runs[2]?.env.DIRECT_URL).toBe(runs[1]?.env.DATABASE_URL);
        expect(runs[2]?.env.PGHOST).toBe("database");
        expect(docker.calls.some((c) => c.args.includes("--internal"))).toBe(true);
      } else expect(runs[0]?.args).toContain("none");
      expect([...docker.resources.keys()]).toEqual(["existing"]);
    },
  );

  it.each([
    ["database", "DATABASE_FAILED"],
    ["migration", "MIGRATION_FAILED"],
    ["startup", "STARTUP_FAILED"],
    ["exit", "STARTUP_FAILED"],
    ["probe", "PROBE_FAILED"],
    ["timeout", "TIMEOUT"],
    ["cancel", "CANCELLED"],
    ["cleanup", "CLEANUP_FAILED"],
  ])("handles %s with independent cleanup", async (failure, code) => {
    const { cwd } = project();
    vi.useFakeTimers();
    const controller = new AbortController();
    const docker = engine(failure, failure === "cancel" ? controller : undefined);
    const promise = invoke(cwd, docker, { smoke: true, timeout: "30" }, env, controller);
    await vi.advanceTimersByTimeAsync(31000);
    const { errors, data } = await promise;
    expect(errors[0].code).toBe(code);
    if (failure === "migration")
      expect(docker.calls.filter((c) => c.args[0] === "run")).toHaveLength(2);
    expect([...docker.resources.keys()]).toEqual(["existing", ...data.cleanupFailures]);
    expect(data.cleanupFailures).toHaveLength(failure === "cleanup" ? 1 : 0);
  });
});
