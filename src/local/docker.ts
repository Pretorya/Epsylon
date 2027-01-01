import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { artifactDiagnostics } from "../detectors/artifact-log.js";
import { generateDockerfile } from "../generators/docker.js";
import { failureHint } from "../targets/failures.js";
import type { LocalPlan } from "./plan.js";

export class BuildError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly diagnostics: ReturnType<typeof artifactDiagnostics> = [],
  ) {
    super(message);
  }
}

type Result = { ok: boolean; out: string; log: string };
export type DockerRun = (
  args: string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  dockerfile?: string,
) => Promise<Result>;

// Only derived diagnostics leave this module. Neither Docker's errors nor the
// application's output are safe to display, even on a failed spawn.
export const runDocker: DockerRun = (args, env, signal, dockerfile) =>
  new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn("docker", args, {
      env,
      stdio: [dockerfile ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "",
      log = "";
    const cancel = () => {
      child.kill("SIGTERM");
      timer = setTimeout(() => child.kill("SIGKILL"), 3000);
    };
    let timer: NodeJS.Timeout | undefined;
    signal.addEventListener("abort", cancel, { once: true });
    if (dockerfile) {
      // Docker may close stdin early when the builder is unavailable.
      child.stdin?.on("error", () => {});
      child.stdin?.end(dockerfile);
    }
    child.stdout?.on("data", (chunk) => {
      out = (out + chunk).slice(-131072);
    });
    child.stderr?.on("data", (chunk) => {
      log = (log + chunk).slice(-131072);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      resolve({ ok: code === 0, out: out.trim(), log });
    });
  });

const unavailable = "Check that Docker with BuildKit is installed and the local daemon is running.";
const local = /^(?:unix:\/\/\/|npipe:\/\/\/\/\.\/pipe\/)/;

export class Docker {
  readonly project = `epsylon-${randomUUID()}`;
  private readonly env: NodeJS.ProcessEnv = {};
  private readonly resources: { kind: "container" | "network" | "image"; name: string }[] = [];
  constructor(
    private readonly run: DockerRun,
    private readonly signal: AbortSignal,
    env: NodeJS.ProcessEnv,
    private readonly artifactProxy?: string,
  ) {
    for (const key of [
      "PATH",
      "HOME",
      "USERPROFILE",
      "SYSTEMROOT",
      "TEMP",
      "TMP",
      "XDG_RUNTIME_DIR",
      "DOCKER_CONFIG",
      "DOCKER_HOST",
      "DOCKER_CONTEXT",
    ]) {
      if (env[key]) this.env[key] = env[key];
    }
  }

  async call(args: string[], inputs: Record<string, string> = {}, dockerfile?: string) {
    this.signal.throwIfAborted();
    const result = await this.run(args, { ...this.env, ...inputs }, this.signal, dockerfile);
    this.signal.throwIfAborted();
    return result;
  }

  async check() {
    const host = this.env.DOCKER_HOST;
    if (host && !local.test(host))
      throw new BuildError("DOCKER_REMOTE", "Choose a local Docker socket before building.");
    const context = await this.call([
      "context",
      "inspect",
      "--format",
      "{{.Endpoints.docker.Host}}",
    ]);
    if (!context.ok) throw new BuildError("DOCKER_UNAVAILABLE", unavailable);
    if (!local.test(context.out))
      throw new BuildError("DOCKER_REMOTE", "Choose a local Docker context before building.");
    // Pin the inspected socket even if the active context changes during cleanup.
    delete this.env.DOCKER_CONTEXT;
    this.env.DOCKER_HOST = context.out;
    if (!(await this.call(["version", "--format", "{{.Server.Version}}"])).ok)
      throw new BuildError("DOCKER_UNAVAILABLE", unavailable);
  }

  async build(plan: LocalPlan, target: "runner" | "migrator") {
    const tag = `${this.project}:${target}`;
    this.resources.push({ kind: "image", name: tag });
    const args = [
      "build",
      "--progress=plain",
      "--file",
      this.artifactProxy ? "-" : plan.dockerfile,
      "--target",
      target,
      "--tag",
      tag,
    ];
    const env: Record<string, string> = { DOCKER_BUILDKIT: "1" };
    if (target === "runner") {
      Object.assign(env, plan.build);
      for (const name of plan.args)
        if (Object.hasOwn(plan.build, name)) args.push("--build-arg", name);
      for (const name of plan.secrets) args.push("--secret", `id=${name},env=${name}`);
      if (plan.secrets.length) {
        env.EPSYLON_BUILD_ID = this.project;
        args.push("--build-arg", "EPSYLON_BUILD_ID");
      }
    }
    if (this.artifactProxy) {
      env.EPSYLON_ARTIFACT_PROXY = this.artifactProxy;
      args.push("--secret", "id=EPSYLON_ARTIFACT_PROXY,env=EPSYLON_ARTIFACT_PROXY", "--no-cache");
    }
    const result = await this.call(
      [...args, plan.context],
      env,
      this.artifactProxy ? generateDockerfile(plan.manifest, true) : undefined,
    );
    if (!result.ok) {
      const log = `${result.log}\n${result.out}`;
      const diagnostics = artifactDiagnostics(log);
      const hint =
        diagnostics[0]?.action ||
        (this.artifactProxy && log.includes("Error: Unsupported Node version for artifact proxy")
          ? "The build image needs Node 22.21+ on 22.x or Node 24+ for the artifact proxy."
          : undefined) ||
        (this.artifactProxy &&
        /ECONNREFUSED|EAI_AGAIN|ENOTFOUND|ETIMEDOUT|proxy authentication|temporary error|bad proxy|connection refused/i.test(
          log,
        )
          ? "Check that the approved artifact proxy is reachable from BuildKit and allows the dependency hosts."
          : undefined) ||
        failureHint(log) ||
        (this.artifactProxy
          ? "Check BuildKit secret mount support, approved proxy connectivity and the application build inputs."
          : "Check the root lockfile, build inputs, Docker connectivity and Next.js standalone output.");
      throw new BuildError(
        target === "runner" ? "BUILD_FAILED" : "MIGRATION_FAILED",
        `Docker failed to build ${target}. ${hint}`,
        diagnostics,
      );
    }
    const image = await this.call(["image", "inspect", "--format", "{{.Id}}", tag]);
    if (!image.ok || !/^sha256:[a-f0-9]{64}$/.test(image.out))
      throw new BuildError(
        "IMAGE_INVALID",
        "Docker could not identify the local image. Check the BuildKit image store.",
      );
    return { tag, id: image.out };
  }

  own(kind: "network" | "container", suffix: string) {
    const name = `${this.project}-${suffix}`;
    this.resources.push({ kind, name });
    return name;
  }

  get label() {
    return `epsylon.smoke=${this.project}`;
  }

  // Register before creation: cancellation can race with the daemon. Recheck
  // ownership, remove by ID and untag only this run's unique image references.
  async cleanup(keepRunner: boolean) {
    const failed: string[] = [];
    for (const { kind, name } of this.resources.reverse()) {
      if (keepRunner && kind === "image" && name.endsWith(":runner")) continue;
      const run = (args: string[]) => this.run(args, this.env, AbortSignal.timeout(15000));
      try {
        const image = kind === "image";
        const found = await run([
          kind,
          "ls",
          ...(kind === "container" ? ["--all"] : []),
          "--no-trunc",
          "--filter",
          image ? `reference=${name}` : `label=${this.label}`,
          "--format",
          image
            ? "{{.Repository}}:{{.Tag}}"
            : kind === "container"
              ? "{{.Names}} {{.ID}}"
              : "{{.Name}} {{.ID}}",
        ]);
        if (!found.ok) throw new Error();
        const match = found.out.split("\n").find((line) => line.split(" ")[0] === name);
        if (!match) continue;
        const id = image ? name : match.split(" ")[1];
        if (!id || (!image && !/^[a-f0-9]{64}$/.test(id))) throw new Error();
        if (
          !(await run([kind, "rm", ...(kind === "container" ? ["--force", "--volumes"] : []), id]))
            .ok
        )
          throw new Error();
      } catch {
        failed.push(name);
      }
    }
    return failed;
  }
}
