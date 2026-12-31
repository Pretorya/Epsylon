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
import { routeAccess, routeMessages } from "./build-inputs.js";
import { previewLockfile } from "./install.js";
import { proposeMigrationHook } from "./migration-hook.js";
import { proposeNextConfig } from "./next-config.js";
import { applyReviewedEdit } from "./reviewed-edit.js";
import { stepByName } from "./steps.js";

type Options = { cwd?: string | null; json?: boolean; apply?: string | null; migrations?: boolean };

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
function preview(cwd: string, migrations = false) {
  if (realpathSync.native(cwd) !== cwd) throw Error();
  const inputs: string[] = [];
  function read(file: string) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isFile() || stat.nlink !== 1) throw Error();
    const source = readFileSync(file, "utf8");
    inputs.push(file, source);
    return source;
  }
  const pkg = read(join(cwd, "package.json"));
  if (!pkg || !dependencyVersion(parsePackageJson(pkg), "next")) throw Error();
  read(join(cwd, "pnpm-workspace.yaml"));
  const root = workspaceRoot(cwd, read);
  if (migrations) return proposeMigrationHook(cwd, root, pkg, inputs, read);
  return proposeNextConfig(cwd, inspectNextConfig(cwd, root), inputs);
}

export function runFix({ cwd, json, apply, migrations }: Options, io: ProgramIO) {
  function fail(code: string, message: string) {
    if (json)
      writeJsonEnvelope(io, { command: "fix", status: "error", errors: [{ code, message }] });
    else io.writeErr(`${message}\n`);
    return EXIT_ERROR;
  }

  if (cwd === null || apply === null || cwd === "")
    return fail("FIX_INPUT_INVALID", "Select one application and supply at most one preview ID.");
  const app = resolve(cwd ?? process.cwd());
  let change: ReturnType<typeof preview>;
  try {
    change = preview(app, migrations);
  } catch {
    return fail(
      "FIX_INPUT_INVALID",
      migrations
        ? "Check package.json, epsylon.yaml, ORM configuration, migration files and links. Review a new epsylon fix --migrations preview."
        : "Select one Next.js app with --cwd. Check package.json, workspace settings, permissions and links, then run epsylon fix again.",
    );
  }
  if (apply !== undefined) {
    if (change.kind !== "edit" || apply !== change.id)
      return fail(
        "FIX_PREVIEW_MISMATCH",
        `Preview mismatch. Run epsylon fix${migrations ? " --migrations" : ""} again in the selected app and review the new result.`,
      );
    try {
      applyReviewedEdit(app, change, () => preview(app, migrations));
    } catch {
      return fail(
        "FIX_APPLY_FAILED",
        `Could not safely apply ${change.file}. Check permissions and local changes, then review a fresh epsylon fix preview.`,
      );
    }
  }

  // Advisory only. Lockfiles are never included in an approval or written by fix.
  let routes: ReturnType<typeof routeAccess> = [];
  let install: ReturnType<typeof previewLockfile> | undefined;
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
  const reason = change.kind === "unchanged" ? unchanged : change.reason;
  const proposal = change.kind === "edit" && apply === undefined ? change : undefined;
  let next = "Run epsylon doctor to check for other issues.";
  if (proposal) {
    const command = migrations ? "epsylon fix --migrations" : "epsylon fix";
    next = `Review the diff. In the same app directory, run ${command} --apply ${proposal.id}`;
  } else if (migrations && action === "applied") {
    next = "Run epsylon plan. Review the migration job and SQL before deploying.";
  } else if (action === "manual") {
    next = migrations
      ? "Check the scripts and database.migrations, then run epsylon doctor."
      : "Review the configuration manually, then run epsylon fix again.";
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
    if (proposal) io.writeOut(proposal.diff);
    io.writeOut(`${next}\n`);
  }
  return EXIT_SUCCESS;
}
