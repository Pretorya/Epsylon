import { lstatSync } from "node:fs";
import type { Command } from "commander";
import type { artifactDiagnostics } from "../detectors/artifact-log.js";
import type { ProgramIO } from "../io.js";
import { autoBuild, autoReport } from "../local/auto-build.js";
import { BuildError, Docker, type DockerRun, runDocker } from "../local/docker.js";
import { contextStamp } from "../local/evidence.js";
import { prepareBuild } from "../local/plan.js";
import { type Stage, smokeTest } from "../local/smoke.js";
import { DEFAULT_NODE_MAJOR } from "../manifest/schema.js";
import { EXIT_ERROR, EXIT_SUCCESS, type JsonError, writeJsonEnvelope } from "../output/json.js";
import { DEFAULT_WAIT_TIMEOUT_SECONDS, parseTimeout } from "./deploy-wait.js";
import { probeSettings } from "./probe.js";
import { stepByName } from "./steps.js";

interface BuildOptions {
  cwd?: string;
  json?: boolean;
  envFile?: string;
  smoke?: boolean;
  auto?: boolean;
  artifactProxy?: boolean;
  probePath?: string;
  expectStatus?: string;
  timeout?: string;
}

export function registerBuild(program: Command, io: ProgramIO) {
  program
    .command("build")
    .description(stepByName("build").description)
    .option("--json", "print machine-readable JSON output")
    .option("--cwd <path>", "application directory containing epsylon.yaml", process.cwd())
    .option("--env-file <path>", "read declared inputs from a private dotenv file")
    .option(
      "--artifact-proxy",
      "use EPSYLON_ARTIFACT_PROXY for dependency and build steps (BuildKit, Node 22.21+ or 24+)",
    )
    .option("--auto", "enable standalone output and plan in a temporary local copy (experimental)")
    .option("--smoke", "run the image with disposable services, then remove the test resources")
    .option("--probe-path <path>", "with --smoke, GET this path (default: /)")
    .option(
      "--expect-status <codes>",
      "with --smoke, accept these comma-separated HTTP codes (default: 2xx/3xx)",
    )
    .option(
      "--timeout <seconds>",
      `total budget for build and smoke (default ${DEFAULT_WAIT_TIMEOUT_SECONDS})`,
    )
    .action(async (options: BuildOptions) => {
      process.exitCode = await runBuild(options, io);
    });
}

const proxyScope =
  "Use BuildKit secret environment mounts during dependency setup, install, generation and build. Requires Node 22.21+ on 22.x or Node 24+, and a reachable, trusted HTTP(S) proxy without credentials. Runtime and base-image pulls are unchanged.";

function approvedProxy(raw: string | undefined) {
  if (raw && /^https?:\/\/[^\s/?#@\\]+\/?$/.test(raw)) {
    try {
      const url = new URL(raw);
      if (url.hostname && !url.username && !url.password) return url.origin;
    } catch {
      /* Do not expose a URL or parser error. */
    }
  }
  throw new BuildError(
    "INPUT_INVALID",
    `Set EPSYLON_ARTIFACT_PROXY to a proxy origin with no path, query or credentials. ${proxyScope}`,
  );
}

export async function runBuild(
  options: BuildOptions,
  io: ProgramIO,
  deps: { run?: DockerRun; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
) {
  const start = Date.now();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const smoke = !!options.smoke;
  let auto = options.auto ? autoReport() : undefined;
  const env = deps.env ?? process.env;
  const signal = deps.signal
    ? AbortSignal.any([controller.signal, deps.signal])
    : controller.signal;
  let docker: Docker | undefined;
  let diagnostics: ReturnType<typeof artifactDiagnostics> = [];
  const errors: JsonError[] = [];
  let stage: Stage = "plan";
  let image: { id: string; tag: string } | null = null;
  let stamp: string | null = null;
  let probe = null;
  let cleanup: string[] = [];
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    const timeout = parseTimeout(options.timeout);
    if (!timeout || timeout > 2147483)
      throw new BuildError(
        "INPUT_INVALID",
        "Use --timeout with whole seconds between 1 and 2147483.",
      );
    if (
      auto &&
      (smoke ||
        options.artifactProxy ||
        options.probePath !== undefined ||
        options.expectStatus !== undefined)
    )
      throw new BuildError(
        "INPUT_INVALID",
        "Use --auto without --smoke, probe options or --artifact-proxy.",
      );
    if (!smoke && (options.probePath !== undefined || options.expectStatus !== undefined))
      throw new BuildError("INPUT_INVALID", "--probe-path and --expect-status require --smoke.");
    const settings = probeSettings(options.probePath, options.expectStatus);
    if (typeof settings === "string") throw new BuildError("INPUT_INVALID", settings);
    timer = setTimeout(() => {
      timedOut = true;
      cancel();
    }, timeout * 1000);
    if (auto) {
      const result = await autoBuild(options.cwd ?? process.cwd(), signal, {
        run: deps.run ?? runDocker,
        env,
        envFile: options.envFile,
      });
      auto = result.auto;
      stage = result.stage;
      image = result.image ?? null;
      cleanup = result.cleanupFailures;
      for (const error of result.errors) {
        if (error.code === "CLEANUP_FAILED") continue;
        if (error.code === "CANCELLED" && timedOut)
          errors.push({ code: "TIMEOUT", message: `Local ${stage} timed out.` });
        else errors.push({ code: error.code, message: error.message });
        diagnostics.push(...error.diagnostics);
      }
    } else {
      const plan = prepareBuild(options.cwd ?? process.cwd(), smoke, env, options.envFile);
      if (options.artifactProxy) {
        if (lstatSync(`${plan.dockerfile}.dockerignore`, { throwIfNoEntry: false }))
          throw new BuildError(
            "INPUT_INVALID",
            "Review the Dockerfile-specific ignore file. The artifact proxy requires the root .dockerignore rules.",
          );
        const version = plan.manifest.stack.nodeVersion ?? String(DEFAULT_NODE_MAJOR);
        const [major, minor] = version.split(".").map(Number);
        if (!major || !(major >= 24 || (major === 22 && (minor === undefined || minor >= 21))))
          throw new BuildError("INPUT_INVALID", proxyScope);
        if (
          plan.manifest.environment.variables.some((v) =>
            /^(?:(?:https?|no|all)_proxy|NODE_USE_ENV_PROXY|EPSYLON_ARTIFACT_PROXY)$/i.test(v.name),
          )
        )
          throw new BuildError(
            "INPUT_INVALID",
            "Remove conflicting proxy declarations from environment.variables before enabling the build proxy.",
          );
      }
      const proxy = options.artifactProxy ? approvedProxy(env.EPSYLON_ARTIFACT_PROXY) : undefined;
      if (proxy && !options.json) io.writeOut(`${proxyScope}\n`);
      docker = new Docker(deps.run ?? runDocker, signal, env, proxy);
      if (options.json) stamp = contextStamp(plan.context, plan.manifest.project.root);
      stage = "docker";
      await docker.check();
      stage = "build";
      image = await docker.build(plan, "runner");
      if (smoke) {
        const status = await smokeTest(docker, plan, image.id, settings, signal, (value) => {
          stage = value;
        });
        probe = { ...settings, status };
      }
    }
  } catch (error) {
    if (error instanceof BuildError) diagnostics = error.diagnostics;
    if (signal.aborted)
      errors.push({
        code: timedOut ? "TIMEOUT" : "CANCELLED",
        message: `Local ${stage} ${timedOut ? "timed out" : "was cancelled"}.`,
      });
    else if (error instanceof BuildError) errors.push({ code: error.code, message: error.message });
    else if (stage === "plan")
      errors.push({
        code: "PLAN_INVALID",
        message:
          "Check the app directory, epsylon.yaml and required files. Run epsylon init --update and epsylon plan.",
      });
    else
      errors.push({
        code: "DOCKER_UNAVAILABLE",
        message:
          stage === "docker"
            ? "Docker is unavailable. Check that the CLI is on PATH and the local daemon is running."
            : `Docker unavailable during ${stage}. Check the local Docker CLI and daemon.`,
      });
  } finally {
    clearTimeout(timer);
    if (docker) cleanup = await docker.cleanup(!smoke && !errors.length);
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
  if (cleanup.length)
    errors.push({
      code: "CLEANUP_FAILED",
      message: `Check and remove remaining local resources: ${cleanup.join(", ")}.`,
    });
  if (auto && errors.length && !cleanup.length) {
    auto.nextStep =
      errors[0]?.code === "TIMEOUT"
        ? "Review the build duration and retry with a longer --timeout."
        : errors[0]?.code === "CANCELLED"
          ? "Retry epsylon build --auto when ready."
          : (errors[0]?.message ?? auto.nextStep);
  }
  const elapsedMs = Date.now() - start;
  const remove = image && !smoke ? `docker image rm ${image.tag}` : null;
  const status = errors.length ? "error" : "success";
  if (options.json)
    writeJsonEnvelope(io, {
      command: "build",
      status,
      data: {
        stage,
        smoke,
        image,
        elapsedMs,
        probe,
        remove,
        cleanupFailures: cleanup,
        contextStamp: stamp,
        ...(auto ? { auto } : {}),
        ...(!auto && options.artifactProxy
          ? { artifactProxy: { enabled: true, scope: proxyScope } }
          : {}),
        ...(diagnostics.length ? { artifactDiagnostics: diagnostics } : {}),
      },
      errors,
    });
  else {
    if (auto) {
      if (auto.config)
        io.writeOut(
          `Standalone output enabled in temporary ${auto.config.file} (${auto.config.action}).\n`,
        );
      if (auto.planDirectory) io.writeOut(`Planned in temporary ${auto.planDirectory}\n`);
      io.writeOut(`Original source ${auto.integrity}. Temporary cleanup ${auto.cleanup}.\n`);
      if (!errors.some((error) => error.message === auto.nextStep))
        io.writeOut(`${auto.nextStep}\n`);
    }
    if (image) io.writeOut(`Built ${image.tag} (${image.id}).\n`);
    if (probe) io.writeOut(`GET ${probe.path} returned HTTP ${probe.status}.\n`);
    if (remove) io.writeOut(`Local image retained. Remove with ${remove}.\n`);
    if (smoke && image && !cleanup.length)
      io.writeOut("Removed smoke resources and test image tags.\n");
    for (const error of errors) io.writeErr(`${error.message}\n`);
    io.writeOut(`Elapsed ${elapsedMs} ms. Docker manages cached layers and base images.\n`);
  }
  return errors.length ? EXIT_ERROR : EXIT_SUCCESS;
}
