import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Command } from "commander";
import { inspectNextConfig } from "../detectors/next-config.js";
import { dependencyVersion, parsePackageJson } from "../detectors/stack.js";
import { workspaceRoot } from "../detectors/workspace.js";
import type { ProgramIO } from "../io.js";
import { EXIT_ERROR, EXIT_SUCCESS, writeJsonEnvelope } from "../output/json.js";
import { previewLockfile } from "./install.js";
import { applyNextConfig, proposeNextConfig } from "./next-config.js";
import { stepByName } from "./steps.js";

type Options = { cwd?: string | null; json?: boolean; apply?: string | null };

// Commander normally uses the last occurrence. Never silently replace an approval or app.
function once(value: string, previous: unknown) {
  return previous === undefined ? value : null;
}

export function registerFix(program: Command, io: ProgramIO): void {
  const step = stepByName("fix");
  program
    .command(step.name)
    .description(step.description)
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

// Read only the metadata that selects the application and its tracing root.
// Installation advice is separate from the inputs covered by the approval.
function preview(cwd: string) {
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
  return proposeNextConfig(cwd, inspectNextConfig(cwd, root), inputs);
}

function runFix({ cwd, json, apply }: Options, io: ProgramIO) {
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
    change = preview(app);
  } catch {
    return fail(
      "FIX_INPUT_INVALID",
      "Select one Next.js app with --cwd. Check package.json, workspace settings, permissions and links, then run epsylon fix again.",
    );
  }
  if (apply !== undefined) {
    if (change.kind !== "edit" || apply !== change.id)
      return fail(
        "FIX_PREVIEW_MISMATCH",
        "Preview mismatch. Run epsylon fix again in the selected app and review the new result.",
      );
    try {
      applyNextConfig(app, change, () => preview(app));
    } catch {
      return fail(
        "FIX_APPLY_FAILED",
        `Could not safely apply ${change.file}. Check permissions and local changes, then review a fresh epsylon fix preview.`,
      );
    }
  }

  // Advisory only. Lockfiles are never included in an approval or written by fix.
  let install: ReturnType<typeof previewLockfile> | undefined;
  if (apply === undefined) {
    try {
      install = previewLockfile(app);
    } catch {
      return fail(
        "FIX_INPUT_INVALID",
        "Cannot inspect install inputs. Check the workspace package.json and lockfiles.",
      );
    }
  }
  const action =
    change.kind === "edit" ? (apply === undefined ? "preview" : "applied") : change.kind;
  const reason =
    change.kind === "unchanged" ? "The Next.js standalone settings already match." : change.reason;
  const proposal = change.kind === "edit" && apply === undefined ? change : undefined;
  const next = proposal
    ? `Review the diff. In the same app directory, run epsylon fix --apply ${proposal.id}`
    : action === "manual"
      ? "Review the configuration manually, then run epsylon fix again."
      : "Run epsylon doctor to check for other issues.";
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
    if (proposal) io.writeOut(proposal.diff);
    io.writeOut(`${next}\n`);
  }
  return EXIT_SUCCESS;
}
