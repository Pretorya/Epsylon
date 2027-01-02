import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBuild } from "../src/commands/build.js";
import { runDoctor } from "../src/commands/doctor.js";
import { runInit } from "../src/commands/init.js";
import { runPlan } from "../src/commands/plan.js";
import { generateDockerFiles } from "../src/generators/docker.js";
import { autoBuild } from "../src/local/auto-build.js";
import type { DockerRun } from "../src/local/docker.js";
import { readManifestFile, writeManifestFile } from "../src/manifest/document.js";

vi.mock("node:timers/promises", () => ({
  setTimeout: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
}));

const temp: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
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

describe("doctor readiness with a build result", () => {
  function evidenceFile() {
    const dir = mkdtempSync(join(tmpdir(), "epsylon-report-"));
    temp.push(dir);
    return join(dir, "result.json");
  }

  function report(cwd: string, buildResult: string) {
    let out = "";
    const code = runDoctor(
      { cwd, json: true, buildResult },
      {
        writeOut: (s) => {
          out += s;
        },
        writeErr: () => {
          throw Error();
        },
      },
    );
    expect(code, out).toBe(0);
    expect(out).not.toMatch(
      /private-(?:url|token|source|error|manual-edit|log-value|build-value|runtime-value|host-value)/,
    );
    const envelope = JSON.parse(out);
    expect(envelope.status).toBe("success");
    return envelope.data.readiness;
  }

  async function save(file: string, cwd: string, smoke: boolean, failure = "") {
    const result = await invoke(cwd, engine(failure), {
      smoke,
      ...(smoke ? { probePath: "/ready", expectStatus: "204" } : {}),
    });
    const envelope = { schemaVersion: 1, command: "build", ...result };
    writeFileSync(file, JSON.stringify(envelope));
    return envelope;
  }

  it("only reports ready after a matching smoke result, even when local tools and the plan pass", async () => {
    const result = evidenceFile();
    const bin = join(result, "..");
    for (const name of ["git", "npm", "docker"])
      writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    vi.stubEnv("PATH", bin);
    const root = mkdtempSync(join(tmpdir(), "epsylon-ready-"));
    temp.push(root);
    const dependencies = { next: "16.5.0" };
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "shop", scripts: { build: "next build" }, dependencies }),
    );
    writeFileSync(
      join(root, "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 3,
        packages: { "": { dependencies }, "node_modules/next": { version: dependencies.next } },
      }),
    );
    writeFileSync(join(root, "next.config.js"), 'module.exports={output:"standalone"};');
    const io = { writeOut: () => {}, writeErr: () => {} };
    expect(runInit({ cwd: root }, io)).toBe(0);
    expect(runPlan({ cwd: root }, io)).toBe(0);
    await save(result, root, false);
    const plain = report(root, result);
    expect(plain.status).toBe("partial");
    expect(plain.groups.slice(-2)).toMatchObject([{ status: "pass" }, { status: "unknown" }]);
    const smoke = await save(result, root, true);
    const ready = report(root, result);
    expect(ready.status).toBe("ready");
    expect(ready.nextAction).toContain("epsylon deploy --dry-run");
    expect(ready.groups.every((g: { status: string }) => g.status === "pass")).toBe(true);
    for (const probe of [
      null,
      { ...smoke.data.probe, status: 503 },
      { ...smoke.data.probe, path: "/private-url?secret=private-token" },
    ]) {
      writeFileSync(result, JSON.stringify({ ...smoke, data: { ...smoke.data, probe } }));
      expect(report(root, result).groups.at(-1).status).toBe("unknown");
    }
    writeFileSync(result, JSON.stringify(smoke));
    writeFileSync(join(root, ".epsylon/Dockerfile"), "private-manual-edit");
    const stale = report(root, result);
    expect(stale.nextAction).toContain("epsylon plan");
    expect(stale.groups.slice(-2)).toMatchObject([{ status: "stale" }, { status: "stale" }]);
  });

  it("invalidates the selected member on sibling edits and refuses linked or untrusted results", async () => {
    const { cwd, root } = project(false, true);
    const result = evidenceFile();
    await save(result, cwd, true);
    expect(report(cwd, result).groups.at(-1).status).toBe("pass");
    writeFileSync(join(root, "shared.js"), "private-source");
    expect(report(cwd, result).groups.at(-1).status).toBe("stale");
    const link = evidenceFile();
    symlinkSync(result, link);
    for (const input of [
      "private-error",
      "x".repeat(65537),
      '{"command":"status","status":"success"}',
    ]) {
      writeFileSync(result, input);
      expect(report(cwd, result).groups.at(-1).status).toBe("unknown");
    }
    await save(result, cwd, true);
    expect(report(cwd, link).groups.at(-1).status).toBe("unknown");
  });

  it.each([
    ["build", 4],
    ["migration", 3],
    ["database", 5],
    ["startup", 5],
    ["cleanup", 4],
  ] as const)(
    "reports %s failures as blockers without changing the doctor exit code",
    async (failure, index) => {
      const { cwd } = project();
      const file = evidenceFile();
      await save(file, cwd, true, failure);
      const result = report(cwd, file);
      expect(result.status).toBe("blocked");
      expect(result.groups[index].status).toBe("blocker");
      expect(result.groups.at(-1).status).not.toBe("pass");
    },
  );
});

describe("opt-in artifact proxy", () => {
  const inputs = { ...env, EPSYLON_ARTIFACT_PROXY: "http://private-proxy:3128" };
  it("does not consult the proxy unless explicitly enabled", async () => {
    const docker = engine();
    const result = await invoke(project(false).cwd, docker, {}, inputs);
    expect(result.status).toBe("success");
    expect(result.data.artifactProxy).toBeUndefined();
    expect(JSON.stringify(docker.calls)).not.toContain("EPSYLON_ARTIFACT_PROXY");
  });
  it("only sends the secret to the two builds and leaves runtime and plan intact", async () => {
    const { cwd } = project();
    const docker = engine();
    const files: string[] = [];
    const run = docker.run;
    docker.run = (args, env, signal, file) => {
      if (file) files.push(file);
      return run(args, env, signal);
    };
    const result = await invoke(cwd, docker, { artifactProxy: true, smoke: true }, inputs);
    expect(result.data.artifactProxy.enabled).toBe(true);
    expect(result.status).toBe("success");
    expect(files).toHaveLength(2);
    for (const file of files) {
      expect(file).toContain("id=EPSYLON_ARTIFACT_PROXY,env=HTTPS_PROXY,required=true");
      expect(file).toContain("NODE_USE_ENV_PROXY=1 && pnpm install");
      expect(file).toContain("NODE_USE_ENV_PROXY=1 && pnpm run build");
      expect(file).not.toMatch(
        /private-|^(?:ARG|ENV) .*PROXY|NODE_TLS_REJECT_UNAUTHORIZED|CHECKSUM_IGNORE/m,
      );
      expect(file.split("FROM base AS runner")[1]).not.toContain("PROXY");
    }
    for (const { args, env } of docker.calls) {
      if (args[0] === "build") {
        expect(args).toEqual(
          expect.arrayContaining([
            "--file",
            "-",
            "--no-cache",
            "--secret",
            "id=EPSYLON_ARTIFACT_PROXY,env=EPSYLON_ARTIFACT_PROXY",
          ]),
        );
        expect(env.EPSYLON_ARTIFACT_PROXY).toBe(inputs.EPSYLON_ARTIFACT_PROXY);
      } else expect(env.EPSYLON_ARTIFACT_PROXY).toBeUndefined();
    }
    expect((await invoke(cwd, engine())).status).toBe("success");
  });
  it.each([
    "",
    "https://user:private-pass@example.com",
    "https://example.com?token=private-pass",
    "file:///tmp",
    "https://example.com/private-pass",
    "http://[invalid",
  ])("rejects invalid input without calling Docker (%#)", async (raw) => {
    const docker = engine();
    const result = await invoke(
      project(false).cwd,
      docker,
      { artifactProxy: true },
      { ...env, EPSYLON_ARTIFACT_PROXY: raw },
    );
    expect(result.errors[0].code).toBe("INPUT_INVALID");
    expect(docker.calls).toEqual([]);
  });
  it.each(["20", "22.20.0", "23", "conflict", "ignore"])(
    "blocks incompatible plans before the build (%s)",
    async (value) => {
      const { cwd } = project(false);
      const path = join(cwd, "epsylon.yaml"),
        m = readManifestFile(path);
      if (value === "conflict")
        m.environment.variables.push({ name: "HTTPS_PROXY", required: false, secret: true });
      else if (value === "ignore")
        writeFileSync(join(cwd, ".epsylon/Dockerfile.dockerignore"), "private-file");
      else m.stack.nodeVersion = value;
      writeManifestFile(path, m);
      for (const f of generateDockerFiles(m)) writeFileSync(join(cwd, f.relativePath), f.contents);
      const docker = engine();
      const result = await invoke(cwd, docker, { artifactProxy: true }, inputs);
      expect(result.errors[0].code).toBe("INPUT_INVALID");
      expect(docker.calls).toEqual([]);
    },
  );
  it.each([
    [
      "RUN node -e \"throw Error('Unsupported Node version for artifact proxy')\"\nConnection refused",
      "proxy is reachable",
      undefined,
    ],
    ["Error: Unsupported Node version for artifact proxy", "needs Node", undefined],
    [
      "prisma generate\nError: request to https://binaries.prisma.sh/engine.gz.sha256 failed, reason: Proxy connection ended before receiving CONNECT response",
      "proxy",
      "network",
    ],
    ["Downloading swc binary\nfetch failed", "proxy", "network"],
    [
      "Prisma libquery_engine.so.node: Error loading shared library libssl.so.1.1: No such file",
      "libssl",
      "native-library",
    ],
  ] as const)("classifies %s without a retry", async (log, hint, cause) => {
    const docker = engine("build");
    const run = docker.run;
    docker.run = async (...args) => ({ ...(await run(...args)), log: `private-error\n${log}` });
    const result = await invoke(project(false).cwd, docker, { artifactProxy: true }, inputs);
    expect(result.errors[0].message).toContain(hint);
    expect(result.data.artifactDiagnostics?.[0]?.cause).toBe(cause);
    expect(docker.calls.filter((c) => c.args[0] === "build")).toHaveLength(1);
  });
});

describe("internal isolated build", () => {
  it.each(["success", "drift", "build", "cancel", "cleanup"])(
    "plans only in the copy and handles %s",
    async (kind) => {
      const { root, cwd } = project(false, true);
      writeFileSync(
        join(cwd, "next.config.js"),
        'module.exports = {outputFileTracingRoot: require("node:path").resolve(__dirname, "../..")};',
      );
      const stale = join(cwd, ".epsylon", "Dockerfile");
      writeFileSync(stale, "stale user output");
      const source = join(cwd, "local.ts");
      writeFileSync(source, "pending");
      const controller = new AbortController();
      const fake = engine(kind);
      let context = "";
      let copyPlan = "";
      let seen = "";
      const result = await autoBuild(cwd, controller.signal, {
        env,
        run: async (args, values, signal) => {
          const response = await fake.run(args, values, signal);
          if (args[0] === "build") {
            context = args.at(-1) ?? "";
            copyPlan = readFileSync(args[args.indexOf("--file") + 1] ?? "", "utf8");
            seen = readFileSync(join(context, "apps/web/local.ts"), "utf8");
            if (kind === "drift") writeFileSync(source, "other");
            if (kind === "cancel" || kind === "cleanup") controller.abort();
          }
          if (kind === "cleanup" && args[1] === "rm") return { ...response, ok: false };
          return response;
        },
      });
      expect(context).not.toBe(root);
      expect(copyPlan).toContain("FROM ");
      expect(seen).toBe("pending");
      expect(existsSync(context)).toBe(false);
      expect(readFileSync(stale, "utf8")).toBe("stale user output");
      expect(readFileSync(source, "utf8")).toBe(kind === "drift" ? "other" : "pending");
      expect(result.integrity).toBe(kind === "drift" ? "changed" : "unchanged");
      expect(result.errors.map((e) => e.code)).toEqual(
        {
          success: [],
          drift: ["SOURCE_CHANGED"],
          build: ["BUILD_FAILED"],
          cancel: ["CANCELLED"],
          cleanup: ["CANCELLED", "CLEANUP_FAILED"],
        }[kind],
      );
      expect(result.cleanupFailures).toHaveLength(kind === "cleanup" ? 1 : 0);
      expect(Boolean(result.image)).toBe(kind === "success");
      expect(fake.resources.has("existing")).toBe(true);
      expect(fake.resources.size).toBe(kind === "success" ? 2 : 1);
      expect(JSON.stringify(result)).not.toContain("private-");
    },
  );

  it("stops before Docker for cancellation, migration guards and missing inputs", async () => {
    const { cwd } = project(false);
    const run = vi.fn();
    const build = (signal = new AbortController().signal) =>
      autoBuild(cwd, signal, { run, env: {} });
    expect((await build(AbortSignal.abort())).errors[0]?.code).toBe("CANCELLED");
    expect((await build()).errors[0]?.code).toBe("INPUT_MISSING");
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({ scripts: { build: "prisma migrate deploy && next build" } }),
    );
    expect((await build()).errors[0]?.code).toBe("PLAN_INVALID");
    expect(run).not.toHaveBeenCalled();
  });
});
describe("epsylon build --auto", () => {
  it("reports a relative edit, keeps the runner and honors only approved inputs", async () => {
    const { cwd } = project(false);
    rmSync(join(cwd, ".epsylon"), { recursive: true });
    const envFile = join(cwd, ".env.local");
    writeFileSync(
      envFile,
      "NEXT_PUBLIC_URL=public-site\nBUILD_TOKEN=private-build-value\nWEB_TOKEN=private-runtime-value\n",
    );
    const docker = engine();
    const run = docker.run;
    let config = "";
    let copiedEnv = true;
    docker.run = async (...args) => {
      if (args[0][0] === "build") {
        const context = args[0].at(-1) ?? "";
        config = readFileSync(join(context, "next.config.mjs"), "utf8");
        copiedEnv = existsSync(join(context, ".env.local"));
      }
      return run(...args);
    };
    const { data, status } = await invoke(
      cwd,
      docker,
      { auto: true, envFile },
      { EPSYLON_ARTIFACT_PROXY: "private-proxy" },
    );
    expect(status).toBe("success");
    expect(data).toMatchObject({
      stage: "build",
      contextStamp: null,
      smoke: false,
      probe: null,
      cleanupFailures: [],
      auto: {
        enabled: true,
        config: { file: "next.config.mjs", action: "created" },
        planDirectory: ".epsylon/",
        edits: [{ file: "next.config.mjs", summary: expect.stringContaining("standalone") }],
        integrity: "unchanged",
        cleanup: "complete",
        nextStep: expect.stringContaining("epsylon fix"),
      },
    });
    expect(JSON.stringify(data.auto)).not.toContain(`${tmpdir()}/`);
    expect(data.remove).toBe(`docker image rm ${data.image.tag}`);
    expect(docker.resources.has(data.image.tag)).toBe(true);
    expect(config).toBe('export default {\n  output: "standalone",\n};\n');
    expect(copiedEnv).toBe(false);
    expect(existsSync(join(cwd, "next.config.mjs"))).toBe(false);
    expect(existsSync(join(cwd, ".epsylon"))).toBe(false);
    const build = docker.calls.find((c) => c.args[0] === "build");
    expect(build?.env).toMatchObject({
      NEXT_PUBLIC_URL: "public-site",
      BUILD_TOKEN: "private-build-value",
    });
    expect(build?.env.WEB_TOKEN).toBeUndefined();
    expect(build?.env.EPSYLON_ARTIFACT_PROXY).toBeUndefined();
    expect(build?.args).not.toContain("--network");
  });

  it("distinguishes no-op, refusal and ordinary build output", async () => {
    const { cwd } = project(false);
    const file = join(cwd, "next.config.ts");
    writeFileSync(file, 'export default {output:"standalone",env:{TOKEN:"private-value"}}');
    const noop = await invoke(cwd, engine(), { auto: true });
    expect(noop.data.auto).toMatchObject({ config: { action: "unchanged" }, edits: [] });
    expect(noop.status).toBe("success");
    writeFileSync(file, 'export default {output:"private-conflict"}');
    const docker = engine();
    const refusal = await invoke(cwd, docker, { auto: true });
    expect(refusal.status).toBe("error");
    expect(refusal.errors[0].code).toBe("AUTO_CONFIG_UNSAFE");
    expect(refusal.data.auto).toMatchObject({
      edits: [],
      integrity: "unchanged",
      cleanup: "complete",
    });
    expect(refusal.data.image).toBeNull();
    expect(docker.calls).toHaveLength(0);
    const plain = await invoke(cwd, docker);
    expect(plain.data).not.toHaveProperty("auto");
    expect(plain.status).toBe("success");
  });

  it.each([
    { smoke: true },
    { artifactProxy: true },
    { probePath: "/" },
    { expectStatus: "200" },
    { timeout: "0" },
  ])("rejects incompatible options %j", async (options) => {
    const docker = engine();
    const result = await invoke(project(false).cwd, docker, { auto: true, ...options });
    expect(result.errors[0].code).toBe("INPUT_INVALID");
    expect(result.data.auto.cleanup).toBe("not-started");
    expect(docker.calls).toHaveLength(0);
  });

  it("refuses a second workspace edit and unsafe or missing inputs", async () => {
    const docker = engine();
    const workspace = await invoke(project(false, true).cwd, docker, { auto: true });
    expect(workspace.errors[0].message).toContain("outputFileTracingRoot");
    const { cwd } = project(false);
    const file = join(cwd, "inputs.txt");
    writeFileSync(file, "BUILD_TOKEN=private-build-value");
    for (const envFile of [file, join(cwd, "missing")]) {
      const result = await invoke(cwd, docker, { auto: true, envFile });
      expect(result.errors[0].code).toBe("INPUT_INVALID");
    }
    const result = await invoke(cwd, docker, { auto: true }, { NEXT_PUBLIC_URL: "public-site" });
    expect(result.errors[0].code).toBe("INPUT_MISSING");
    expect(result.data.auto.nextStep).toContain("BUILD_TOKEN");
    expect(docker.calls).toHaveLength(0);
  });

  it.each(["prisma db push && next build", "tsx lib/db/migrate && next build"])(
    "retains the BoxyHQ and conditional migration guards for %s",
    async (build) => {
      const { cwd } = project(true);
      const path = join(cwd, "package.json");
      const pkg = JSON.stringify({ dependencies: { next: "16" }, scripts: { build } });
      writeFileSync(path, pkg);
      mkdirSync(join(cwd, "lib/db"), { recursive: true });
      writeFileSync(
        join(cwd, "lib/db/migrate.ts"),
        'if(!process.env.POSTGRES_URL) process.exit(0); await migrate(db,{migrationsFolder:"private-source"});',
      );
      const docker = engine();
      const result = await invoke(cwd, docker, { auto: true });
      expect(result.errors[0]).toMatchObject({
        code: "PLAN_INVALID",
        message: expect.stringContaining("fix --migrations"),
      });
      expect(result.data.auto.edits).toEqual([]);
      expect(readFileSync(path, "utf8")).toBe(pkg);
      expect(docker.calls).toHaveLength(0);
    },
  );

  it("reports plan and Docker failures with no raw config or Docker log", async () => {
    const { cwd } = project(false);
    const failure = await invoke(cwd, engine("build"), { auto: true });
    expect(failure.errors[0].code).toBe("BUILD_FAILED");
    expect(failure.data.auto.cleanup).toBe("complete");
    const spawn = await invoke(cwd, engine("missing"), { auto: true });
    expect(spawn.errors[0].code).toBe("DOCKER_UNAVAILABLE");
    writeFileSync(join(cwd, "epsylon.yaml"), "private-error: [");
    const invalid = await invoke(cwd, engine(), { auto: true });
    expect(invalid.errors[0].code).toBe("PLAN_INVALID");
    expect(invalid.data.auto.nextStep).toContain("epsylon.yaml");
  });

  it("keeps timeout and cleanup failures in one envelope", async () => {
    vi.useFakeTimers();
    const docker = engine();
    const run = docker.run;
    docker.run = async (args, values, signal) => {
      const response = await run(args, values, signal);
      if (args[0] === "build")
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
      if (args[1] === "rm") return { ...response, ok: false };
      return response;
    };
    const pending = invoke(project(false).cwd, docker, { auto: true, timeout: "1" });
    await vi.advanceTimersByTimeAsync(1100);
    const { errors, data } = await pending;
    expect(errors.map((e: { code: string }) => e.code)).toEqual(["TIMEOUT", "CLEANUP_FAILED"]);
    expect(data.cleanupFailures).toHaveLength(1);
    expect(data.auto.cleanup).toBe("incomplete");
    expect(data.image).toBeNull();
  });

  it("explains temporary changes and cleanup via ProgramIO", async () => {
    const { cwd } = project(false);
    writeFileSync(join(cwd, "next.config.js"), 'module.exports = {env:{TOKEN:"private-value"}}');
    let text = "";
    const write = (line: string) => {
      text += line;
    };
    const code = await runBuild(
      { cwd, auto: true },
      { writeOut: write, writeErr: write },
      { run: engine().run, env },
    );
    expect(code).toBe(0);
    expect(text).toContain("next.config.js");
    expect(text).toMatch(/standalone/i);
    expect(text).toContain("unchanged");
    expect(text).toContain("cleanup complete");
    expect(text).toContain("epsylon fix");
    expect(text).toContain("docker image rm");
    expect(text).not.toMatch(/private-|public-site|epsylon-auto-/);
  });
});
