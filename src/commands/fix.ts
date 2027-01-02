import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Command } from "commander";
import { scanEnv } from "../detectors/env-scan.js";
import { inspectNextConfig } from "../detectors/next-config.js";
import { SourceReview } from "../detectors/source-review.js";
import { dependencyVersion, parsePackageJson } from "../detectors/stack.js";
import { workspaceRoot } from "../detectors/workspace.js";
import type { ProgramIO } from "../io.js";
import { EXIT_ERROR, EXIT_SUCCESS, writeJsonEnvelope } from "../output/json.js";
import { proposeBuildInput } from "./build-input-fix.js";
import { routeAccess, routeMessages } from "./build-inputs.js";
import { previewLockfile } from "./install.js";
import { runLockfileFix } from "./lockfile-fix.js";
import { proposeMigrationHook } from "./migration-hook.js";
import { proposeNextConfig } from "./next-config.js";
import { applyReviewedEdit } from "./reviewed-edit.js";
import { stepByName } from "./steps.js";

type Options = {
  cwd?: string | null;
  json?: boolean;
  apply?: string | null;
  migrations?: boolean;
  lockfile?: boolean;
  resolve?: boolean;
  allowNetwork?: boolean;
  buildInput?: string | null;
  buildInputs?: boolean;
};

// Commander normally uses the last occurrence. Never silently replace an approval or app.
function once(value: string, previous: unknown) {
  return previous === undefined ? value : null;
}

export function registerFix(program: Command, io: ProgramIO): void {
  const step = stepByName("fix");
  program
    .command(step.name)
    .description(step.description)
    .option("--migrations", "review a migration hook against the saved Postgres job")
    .option("--build-inputs", "list build and runtime evidence without granting access")
    .option("--build-input <name>", "review one private build secret", once)
    .option("--lockfile", "review a standalone npm lockfile offline")
    .option("--resolve", "with --lockfile, prepare a reviewable npm candidate in Docker")
    .option("--allow-network", "allow npm registry access for lockfile resolution or verification")
    .option("--json", "print machine-readable JSON output")
    .option("--cwd <path>", "select a Next.js application directory", once)
    .option(
      "--apply <preview-id>",
      "apply only the reviewed preview in the same app directory",
      once,
    )
    .action((options: Options) => {
      process.exitCode = runFix(options, io);
    });
}

// Each approval covers one file and the inputs used to select its edit.
// Installation advice is separate from the inputs covered by the approval.
function preview(cwd: string, migrations = false, build?: string) {
  if (realpathSync.native(cwd) !== cwd) throw Error();
  const inputs: string[] = [];
  function read(file: string) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isFile() || stat.nlink !== 1 || realpathSync.native(file) !== file) throw Error();
    const source = readFileSync(file, "utf8");
    inputs.push(file, source);
    return source;
  }
  const pkg = read(join(cwd, "package.json"));
  if (!pkg || !dependencyVersion(parsePackageJson(pkg), "next")) throw Error();
  read(join(cwd, "pnpm-workspace.yaml"));
  const root = workspaceRoot(cwd, read);
  if (build !== undefined) return proposeBuildInput(cwd, root, build, inputs, read);
  if (migrations) return proposeMigrationHook(cwd, root, pkg, inputs, read);
  return proposeNextConfig(cwd, inspectNextConfig(cwd, root), inputs);
}

export function runFix(
  {
    cwd,
    json,
    apply,
    migrations,
    buildInput,
    buildInputs,
    lockfile,
    resolve: prepare,
    allowNetwork,
  }: Options,
  io: ProgramIO,
) {
  function fail(code: string, message: string) {
    if (json)
      writeJsonEnvelope(io, { command: "fix", status: "error", errors: [{ code, message }] });
    else io.writeErr(`${message}\n`);
    return EXIT_ERROR;
  }

  if (cwd === null || apply === null || cwd === "")
    return fail("FIX_INPUT_INVALID", "Select one application and supply at most one preview ID.");
  if (
    (lockfile && (migrations || buildInputs || buildInput !== undefined)) ||
    (prepare && (!lockfile || apply !== undefined)) ||
    (allowNetwork && (!lockfile || (!prepare && apply === undefined))) ||
    buildInput === null ||
    (buildInput !== undefined && !/^[A-Za-z_]\w*$/.test(buildInput)) ||
    (buildInputs && (buildInput || apply !== undefined)) ||
    (migrations && (buildInput || buildInputs))
  )
    return fail("FIX_INPUT_INVALID", "Choose one fix mode and review one variable at a time.");
  const build = buildInputs ? "" : buildInput;
  const command = migrations
    ? "epsylon fix --migrations"
    : build
      ? `epsylon fix --build-input ${build}`
      : "epsylon fix";
  const app = resolve(cwd ?? process.cwd());
  if (lockfile) return runLockfileFix(app, { json, apply, resolve: prepare, allowNetwork }, io);
  let change: ReturnType<typeof preview>;
  try {
    change = preview(app, migrations, build);
  } catch {
    return fail(
      "FIX_INPUT_INVALID",
      build !== undefined
        ? "Check the selected app, epsylon.yaml, source files and workspace links. Run epsylon fix --build-inputs again."
        : migrations
          ? "Check package.json, epsylon.yaml, ORM configuration, migration files and links. Review a new epsylon fix --migrations preview."
          : "Select one Next.js app with --cwd. Check package.json, workspace settings, permissions and links, then run epsylon fix again.",
    );
  }
  if (apply !== undefined) {
    if (change.kind !== "edit" || apply !== change.id)
      return fail(
        "FIX_PREVIEW_MISMATCH",
        `Preview mismatch. Run ${command} again in the selected app and review the new result.`,
      );
    try {
      applyReviewedEdit(app, change, () => preview(app, migrations, build));
    } catch {
      return fail(
        "FIX_APPLY_FAILED",
        `Could not safely apply ${change.file}. Check permissions and local changes, then review a fresh epsylon fix preview.`,
      );
    }
  }

  // A migration approval does not repair the frozen install. Advisory inspection
  // after a successful write must never turn it into a reported apply failure.
  let routes: ReturnType<typeof routeAccess> = [];
  let install: ReturnType<typeof previewLockfile> | undefined;
  if (migrations && apply !== undefined && change.file === "package.json") {
    try {
      install = previewLockfile(app);
    } catch {
      // The next plan will inspect the lockfile again.
    }
  }
  if (apply === undefined) {
    try {
      install = previewLockfile(app);
      const review = new SourceReview();
      const usage = scanEnv(app, review);
      routes = routeAccess(usage.databaseQueries, review.linked());
    } catch {
      return fail(
        "FIX_INPUT_INVALID",
        "Cannot inspect preview inputs. Check project sources, workspace package.json and lockfiles.",
      );
    }
  }
  const action =
    change.kind === "edit" ? (apply === undefined ? "preview" : "applied") : change.kind;
  const unchanged = migrations
    ? "No migration hook detected in the install or build chain."
    : "The Next.js standalone settings already match.";
  const reason = change.kind === "unchanged" && !("reason" in change) ? unchanged : change.reason;
  const rows = "environmentInputs" in change ? change.environmentInputs : undefined;
  const proposal = change.kind === "edit" && apply === undefined ? change : undefined;
  let next =
    buildInputs && rows?.some((row) => row.decision === "approval-required")
      ? "Run epsylon fix --build-input NAME to review one private input."
      : "Run epsylon doctor to check for other issues.";
  if (proposal) {
    next = `Review the diff. In the same app directory, run ${command} --apply ${proposal.id}`;
  } else if (action === "applied" && (build || change.file === "epsylon.yaml")) {
    next = build
      ? "Run epsylon plan and review the generated secret mounts before deploying."
      : "Run epsylon fix --migrations again to review the package.json change. The build remains blocked.";
  } else if (migrations && action === "applied") {
    next = "Run epsylon plan. Review the migration job and SQL before deploying.";
  } else if (action === "manual" && build === undefined) {
    next = migrations
      ? "Check the scripts and database.migrations, then run epsylon doctor."
      : "Review the configuration manually, then run epsylon fix again.";
  }
  if (
    migrations &&
    (action === "unchanged" || (action === "applied" && change.file === "package.json")) &&
    install?.toolchain.manager === "npm" &&
    install.toolchain.metadata.status === "stale"
  ) {
    next =
      "The migration review leaves a frozen npm ci mismatch. Run epsylon fix --lockfile offline to review eligibility before rebuilding. Review the migration job and SQL with epsylon plan.";
  }
  if (json) {
    writeJsonEnvelope(io, {
      command: "fix",
      status: "success",
      data: {
        app,
        action,
        file: change.file,
        reason,
        next,
        ...(rows ? { environmentInputs: rows } : {}),
        ...(routes.length ? { databaseAccess: routes } : {}),
        ...(install
          ? { toolchain: install.toolchain, installWarnings: install.installWarnings }
          : {}),
        ...(change.kind === "edit" ? { diff: change.diff, previewId: change.id } : {}),
      },
    });
  } else {
    io.writeOut(`App ${app}\n${change.file} ${action}\n${reason}\n`);
    if (install) {
      io.writeOut(`${install.summary}\n`);
      for (const warning of install.installWarnings) io.writeOut(`Manual review: ${warning}\n`);
    }
    for (const { message } of routeMessages(routes)) io.writeOut(`Manual review: ${message}\n`);
    for (const row of rows ?? []) {
      io.writeOut(
        `${row.name} (${row.phase}) ${row.delivery} -> ${row.proposedDelivery} [${row.decision}]\n`,
      );
      if (buildInputs && row.review) io.writeOut(`  ${row.review}\n`);
      for (const e of row.evidence)
        io.writeOut(`  ${e.source} ${e.reason} (${e.phase}, ${e.requirement})\n`);
    }
    if (proposal) io.writeOut(proposal.diff);
    io.writeOut(`${next}\n`);
  }
  return EXIT_SUCCESS;
}
