import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isStandaloneEdit, proposeNextConfig } from "../commands/next-config.js";
import { applyReviewedEdit } from "../commands/reviewed-edit.js";
import { inspectNextConfig } from "../detectors/next-config.js";
import { dependencyVersion, parsePackageJson } from "../detectors/stack.js";
import { workspaceRoot } from "../detectors/workspace.js";
import { BuildError } from "./docker.js";

function refuse(message: string): never {
  throw new BuildError("AUTO_CONFIG_UNSAFE", message);
}

function preview(cwd: string) {
  const pkg = join(cwd, "package.json");
  if (!lstatSync(pkg, { throwIfNoEntry: false })?.isFile())
    refuse("Select a Next.js application with a regular package.json using --cwd.");
  const source = readFileSync(pkg, "utf8");
  if (!dependencyVersion(parsePackageJson(source), "next"))
    refuse("Select the workspace member declaring Next.js with --cwd.");
  const inspection = inspectNextConfig(cwd, workspaceRoot(cwd), { auto: true });
  const { findings } = inspection;
  const change = proposeNextConfig(cwd, inspection, [source]);
  if (change.kind === "manual") refuse(change.reason);
  if (change.kind === "unchanged") return change;
  if (findings.some((f) => f.setting !== "output" && f.state !== "compatible"))
    refuse(
      "Review outputFileTracingRoot with epsylon fix. Automatic builds only add standalone output.",
    );

  if (!isStandaloneEdit(inspection, change))
    refuse("Unexpected Next.js edit. Run epsylon fix and review the proposed diff.");
  return change;
}

// Only called on the private workspace. Never return source text or diff fragments.
export function autoStandalone(cwd: string) {
  try {
    const change = preview(cwd);
    if (change.kind === "unchanged") return { file: change.file, action: "unchanged" as const };
    applyReviewedEdit(cwd, change, () => {
      const current = preview(cwd);
      if (current.kind !== "edit" || current.file !== change.file || current.diff !== change.diff)
        throw Error();
      return current;
    });
    if (preview(cwd).kind !== "unchanged") throw Error();
    return {
      file: change.file,
      action: change.mode === undefined ? ("created" as const) : ("updated" as const),
    };
  } catch (error) {
    if (error instanceof BuildError) throw error;
    refuse(
      "Cannot safely enable standalone output. Check the app and review epsylon fix manually.",
    );
  }
}
