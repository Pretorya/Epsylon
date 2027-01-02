import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Command } from "commander";
import { artifactDiagnostics, readLogTail } from "../detectors/artifact-log.js";
import { scanEnv } from "../detectors/env-scan.js";
import { hasCompose, localExecutable } from "../detectors/local-tools.js";
import { migrationMessage, migrationRisks } from "../detectors/migrations.js";
import { inspectNextConfig } from "../detectors/next-config.js";
import { pageDiagnostics } from "../detectors/page-log.js";
import { prismaPackages } from "../detectors/prisma.js";
import { assessPrisma, prismaImages } from "../detectors/prisma-compatibility.js";
import { SourceReview } from "../detectors/source-review.js";
import { UnsupportedStackError, workspaceApps, workspacePackages } from "../detectors/stack.js";
import { acceptsNodeVersion } from "../detectors/toolchain.js";
import { workspaceRoot } from "../detectors/workspace.js";
import { nodeImage } from "../generators/docker.js";
import type { ProgramIO } from "../io.js";
import { localEvidence } from "../local/evidence.js";
import { MANIFEST_FILENAME, readManifestFile } from "../manifest/document.js";
import type { ManifestV1 } from "../manifest/schema.js";
import { EXIT_ERROR, EXIT_SUCCESS, type JsonObject, writeJsonEnvelope } from "../output/json.js";
import {
  buildDiagnostics,
  buildMessages,
  databaseAccess,
  routeAccess,
  routeMessages,
} from "./build-inputs.js";
import { environmentInputs } from "./environment-inputs.js";
import { buildManifest, detectionWarnings } from "./init.js";
import { installDiagnostics } from "./install.js";
import { nextConfigMessage } from "./next-config.js";
import { publicInputChecks } from "./public-inputs.js";
import { type DoctorCheck as Check, describeReadiness, readiness } from "./readiness.js";
import { stepByName } from "./steps.js";

type Options = {
  cwd?: string;
  json?: boolean;
  buildLog?: string;
  buildResult?: string;
  envFile?: string;
};

export function registerDoctor(program: Command, io: ProgramIO): void {
  const step = stepByName("doctor");
  program
    .command(step.name)
    .description(step.description)
    .option("--json", "print machine-readable JSON output")
    .option("--cwd <path>", "inspect another application directory", process.cwd())
    .option("--env-file <file>", "check public input formats in an explicit dotenv file only")
    .option(
      "--build-log <file>",
      "inspect local logs for artifact, page build and runtime failures",
    )
    .option(
      "--build-result <file>",
      "check a saved local build or smoke JSON result against this checkout",
    )
    .action((options: Options) => {
      process.exitCode = runDoctor(options, io);
    });
}

export function runDoctor(options: Options, io: ProgramIO): number {
  const cwd = resolve(options.cwd ?? process.cwd());
  const checks: Check[] = [];
  let saved: ManifestV1 | undefined;
  const data: JsonObject = { checks };
  const add = (id: string, status: Check["status"], operation: string, message: string) => {
    checks.push({ id, status, operation, message });
  };
  const review = new SourceReview();
  function inspectLog(file: string, record: typeof add) {
    try {
      const log = readLogTail(resolve(file));
      const findings = artifactDiagnostics(log);
      const pages = pageDiagnostics(log, review.routes);
      data.artifactDiagnostics = findings;
      data.pageDiagnostics = pages;
      if (!findings.length && !pages.length)
        record(
          "build-log",
          "skipped",
          "log analysis",
          "No recognized artifact, page build or runtime failure in the last 128 KiB. Check the first failing step.",
        );
      for (const { artifact, stage, cause, evidence, action } of findings)
        record("build-log", "warning", stage, `${artifact} (${cause}). ${evidence} ${action}`);
      for (const { phase, route, evidence, action } of pages)
        record("build-log", "warning", phase, `${route ? `${route} · ` : ""}${evidence} ${action}`);
    } catch {
      record(
        "build-log",
        "error",
        "log analysis",
        "Cannot read the build log. Provide a readable regular file without a symlink.",
      );
    }
  }
  const node = process.versions.node;
  const supported = Number.parseInt(node, 10) >= 24;
  add(
    "node",
    supported ? "pass" : "error",
    "CLI",
    `Node.js ${node}.${supported ? "" : " Install Node.js 24 or later."}`,
  );

  try {
    const root = workspaceRoot(cwd);
    const git = localExecutable("git", root);
    add(
      "git",
      git ? "pass" : "warning",
      "deploy",
      git
        ? "Git found."
        : "Git unavailable. Install Git for repository and branch detection, or set EPSYLON_GIT_REPOSITORY and EPSYLON_GIT_BRANCH.",
    );
    const docker = localExecutable("docker", root);
    add(
      "docker",
      docker ? "pass" : "warning",
      "local build",
      docker
        ? "Docker CLI found."
        : "Install Docker to build images locally. Remote deploys use the host's builder.",
    );
    if (!docker) {
      add(
        "compose",
        "skipped",
        "local preview",
        "Install Docker and retry docker compose version.",
      );
    } else {
      const compose = hasCompose(docker);
      add(
        "compose",
        compose ? "pass" : "warning",
        "local preview",
        compose
          ? "Docker Compose found."
          : "Docker Compose unavailable. Install the Compose plugin and retry docker compose version.",
      );
    }
    const apps = workspaceApps(cwd);
    if (apps.length) {
      data.apps = apps;
      add(
        "workspace",
        "error",
        "init",
        `Choose a Next.js app: ${apps.map((app) => `epsylon doctor --cwd ${app}`).join(" or ")}.`,
      );
    } else {
      saved = inspectProject(cwd, git, data, add, options.envFile, review);
    }
  } catch (error) {
    const reason =
      error instanceof UnsupportedStackError
        ? error.message
        : "Cannot inspect this project. Check directory access, package.json and workspace configuration.";
    add("project", "error", "init", `${reason} Run epsylon doctor --cwd <Next.js app>.`);
  }
  if (options.buildLog !== undefined) {
    // Resolve routes after the scan while keeping log checks first in the v1 envelope.
    const logs: Check[] = [];
    inspectLog(options.buildLog, (id, status, operation, message) =>
      logs.push({ id, status, operation, message }),
    );
    checks.unshift(...logs);
  }
  for (const id of ["package-manager", "lockfile", "build-inputs", "migrations", "next-config"]) {
    if (!checks.some((check) => check.id === id))
      add(id, "skipped", "project analysis", "Resolve the project error and rerun epsylon doctor.");
  }
  const report = readiness(checks, localEvidence(cwd, saved, options.buildResult), !!saved);
  data.readiness = report;
  const errors = checks
    .filter((check) => check.status === "error")
    .map((check) => ({
      code: `DOCTOR_${check.id.replaceAll("-", "_").toUpperCase()}`,
      message: check.message,
    }));
  if (options.json) {
    writeJsonEnvelope(io, {
      command: "doctor",
      status: errors.length ? "error" : "success",
      data,
      ...(errors.length ? { errors } : {}),
    });
  } else {
    io.writeOut(describeReadiness(report, checks));
  }
  return errors.length ? EXIT_ERROR : EXIT_SUCCESS;
}

function inspectProject(
  cwd: string,
  git: string | null,
  data: JsonObject,
  add: (id: string, status: Check["status"], operation: string, message: string) => void,
  envFile: string | undefined,
  review: SourceReview,
) {
  const detected = buildManifest(cwd, "coolify", git, review);
  const { tools, buildInputs } = detected;
  let saved: ManifestV1 | undefined;
  const path = join(cwd, MANIFEST_FILENAME);
  if (existsSync(path)) {
    try {
      saved = readManifestFile(path);
    } catch {
      add(
        "manifest",
        "error",
        "plan",
        "Fix invalid epsylon.yaml. Remaining checks use repository detection only.",
      );
    }
  }
  const manifest = saved ?? detected.manifest;
  const root = detected.manifest.project.root;
  data.root = root;
  if (
    root !== manifest.project.root ||
    (root !== "." && manifest.stack.packageManager !== "pnpm")
  ) {
    add(
      "workspace",
      "error",
      "plan",
      `Detected project.root ${root}. Align epsylon.yaml with the workspace and use pnpm for nested apps. Review epsylon init --update --dry-run.`,
    );
  } else {
    add(
      "workspace",
      "pass",
      "init",
      root === "." ? "Next.js app at the project root." : `Next.js app at ${root}.`,
    );
  }
  if (!acceptsNodeVersion(tools.pkg, process.versions.node))
    add(
      "engines",
      "warning",
      "local build",
      "Local Node.js does not match engines.node. Use a compatible runtime for the project.",
    );
  for (const warning of detectionWarnings(cwd, manifest, detected.unsupported))
    add("detection", "warning", "init", warning);

  const install = installDiagnostics(cwd, manifest, tools);
  if (typeof tools.app?.scripts?.build !== "string" || !tools.app.scripts.build.trim())
    add(
      "build-script",
      "warning",
      "image build",
      "No build script found. Define scripts.build in the app's package.json, for example next build.",
    );
  Object.assign(data, install.data);
  const tool = install.data.toolchain;
  const name = tool.manager === "unknown" ? "npm" : tool.manager;
  const available = localExecutable(name, tools.dir);
  add(
    "package-manager",
    available ? "pass" : "warning",
    "local install",
    available
      ? `${name} found on PATH.`
      : `Install ${name} for local dependency checks. The image provides its own package manager.`,
  );
  const blocked =
    (tool.manager !== "unknown" && !tool.lockfile) ||
    ["stale", "unreadable"].includes(tool.metadata.status);
  const issues = install.installWarnings;
  add(
    "lockfile",
    blocked ? "error" : issues.length ? "warning" : "pass",
    "image install",
    [install.summary, ...issues].join(" "),
  );
  for (const warning of install.vercelWarnings) add("vercel", "warning", "image build", warning);
  if (install.skipped.length)
    add("lockfile-metadata", "skipped", "image install", install.skipped.join(" "));

  const { config, findings } = inspectNextConfig(cwd);
  data.nextConfig = { file: config.file, findings };
  const safe = findings.every((f) => f.state === "compatible" || f.state === "missing");
  for (const finding of findings) {
    const { state } = finding;
    const status = state === "compatible" ? "pass" : state === "incompatible" ? "error" : "warning";
    const hint =
      safe && state === "missing"
        ? " Preview with epsylon fix or epsylon init --fix-next in the app directory."
        : "";
    add("next-config", status, "image build", nextConfigMessage(config.file, finding) + hint);
  }

  const packages = prismaPackages(cwd, tools, tool.lockfile);
  if (packages.length) {
    const images = prismaImages(cwd, nodeImage(manifest.stack));
    const findings = packages.map((pkg) => assessPrisma(pkg, images));
    data.prisma = { images, findings };
    for (const finding of findings)
      add("prisma-engine", finding.status, "image build and runtime", finding.message);
  }

  const inputs = buildDiagnostics(buildInputs, manifest);
  if (inputs.length) data.buildInputs = inputs;
  for (const message of buildMessages(inputs))
    add("build-inputs", "warning", "image build", message);
  if (!inputs.length) add("build-inputs", "pass", "image build", "No build inputs detected.");
  const risks = migrationRisks(cwd);
  const routes = routeAccess(detected.databaseQueries, review.linked());
  const access = databaseAccess(inputs, routes, risks);
  if (access.length) data.databaseAccess = access;
  for (const { phase, message } of routeMessages(routes))
    add("database-access", phase === "runtime" ? "pass" : "warning", phase, message);

  for (const dep of workspacePackages(cwd, tools)) {
    if (dep.build) scanEnv(join(tools.dir, dep.dir), review, `${dep.dir}/`);
  }
  // An ORM datasource is evidence of a possible connection, not proof of a read.
  const datasource = review.inputs
    .get("DATABASE_URL")
    ?.some((item) => item.reason === "Prisma datasource");
  if (datasource)
    for (const route of routes) {
      if (
        route.kind !== "query" ||
        route.phase === "uncertain" ||
        !review.prismaQueries.has(route.source)
      )
        continue;
      review.add("DATABASE_URL", {
        phase: route.phase === "runtime" ? "runtime" : "build",
        requirement: "conditional",
        source: route.source,
        reason: "possible Prisma datasource use",
      });
    }
  const environment = environmentInputs(review, manifest);
  if (environment.length) data.environmentInputs = environment;
  for (const item of environment) {
    const paths = [...new Set(item.evidence.map((e) => e.source))].slice(0, 3);
    const status =
      item.delivery === "blocked" ||
      (item.delivery === "private-runtime" &&
        (item.phase === "build-only" || item.phase === "shared")) ||
      (item.requirement === "required" && !item.settings?.required) ||
      item.phase === "unknown"
        ? "warning"
        : "pass";
    add(
      "environment-input",
      status,
      item.phase,
      `${item.name} (${item.requirement}, ${item.delivery}, ${paths.join(", ") || "epsylon.yaml"}). ${item.action}`,
    );
  }
  if (envFile !== undefined) {
    try {
      const checks = publicInputChecks(resolve(envFile), root, environment);
      data.publicBuildInputs = checks;
      for (const { name, status, action, sources } of checks)
        add(
          "environment-input",
          status === "matches" ? "pass" : "warning",
          "image build",
          `${root} / ${name} (${sources.join(", ")}): ${status} in --env-file. ${action}`,
        );
      if (!checks.length)
        add(
          "environment-input",
          "skipped",
          "image build",
          "No public input formats identified. Review the app schema manually.",
        );
    } catch {
      add(
        "environment-input",
        "error",
        "image build",
        "Cannot read or parse --env-file. Supply a regular dotenv file without a symlink.",
      );
    }
  }
  if (review.dynamic.size) {
    data.dynamicEnvironment = [...review.dynamic].sort();
    add(
      "environment-input",
      "warning",
      "unknown",
      `Dynamic environment access at ${[...review.dynamic].sort().join(", ")}. Trace keys manually. No names or values inferred.`,
    );
  }
  if (risks.length) data.migrationRisks = risks;
  for (const risk of risks) add("migrations", "error", "plan", migrationMessage(risk));
  if (!risks.length)
    add("migrations", "pass", "plan", "No migration risks detected in install or build scripts.");
  return saved;
}
