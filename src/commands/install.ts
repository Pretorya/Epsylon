import { inspectLockfile } from "../detectors/lockfile.js";
import { toolchainInput } from "../detectors/stack.js";
import { vercelCommands } from "../detectors/vercel.js";
import { imageRecipe, packageManagerLabel } from "../generators/docker.js";
import type { ManifestV1 } from "../manifest/schema.js";

const checks = {
  npm: {
    check: "npm ci --dry-run --ignore-scripts",
    repair: "npm install --package-lock-only --ignore-scripts",
  },
  pnpm: {
    check: "pnpm install --frozen-lockfile --ignore-scripts",
    repair: "pnpm install --lockfile-only --ignore-scripts",
  },
  yarn: { check: "yarn install --frozen-lockfile", repair: "yarn install" },
  bun: {
    check: "bun install --frozen-lockfile --ignore-scripts",
    repair: "bun install --lockfile-only --ignore-scripts",
  },
};

/** Live diagnostics for init and plan. No command from the project is evaluated. */
export function installDiagnostics(cwd: string, manifest: ManifestV1, tools = toolchainInput(cwd)) {
  const recipe = imageRecipe(manifest);
  const config = vercelCommands(cwd);
  const overrides = config.overrides.map((field) => ({
    field,
    imageCommand: field === "installCommand" ? recipe.install : recipe.build,
  }));
  const vercelWarnings = overrides.map(
    ({ field, imageCommand }) =>
      `vercel.json sets ${field}. The image runs ${imageCommand}. Compare the steps in .epsylon/MIGRATION.md before building.`,
  );
  if (config.unreadable)
    vercelWarnings.push(
      "Cannot read vercel.json as a JSON object. Check installCommand and buildCommand manually.",
    );

  const info = inspectLockfile(tools, manifest.stack);
  const {
    manager,
    versionSource,
    lockfile,
    otherLockfiles,
    declaredManager,
    declaredVersion,
    metadata,
  } = info;
  const root = manifest.project.root === "." ? "project root" : "workspace root";
  const tool = manager === "unknown" ? "npm fallback" : packageManagerLabel(manifest.stack);
  const source = info.version ? `from ${versionSource}` : versionSource;
  const summary = `The image runs ${recipe.install} at the ${root} using ${tool} (${source}) with ${lockfile ?? "no matching lockfile"}.`;
  const issues: string[] = [];
  if (otherLockfiles.length && lockfile) {
    issues.push(
      `${info.ambiguous ? "Ambiguous lockfiles" : "Several lockfiles were found"}: ${lockfile} is used (${manager}), not ${otherLockfiles.join(", ")}.`,
    );
  } else if (manager !== "unknown" && !lockfile) {
    issues.push(
      `Missing ${manager} lockfile for the image.${otherLockfiles.length ? ` Found ${otherLockfiles.join(", ")}.` : ""}`,
    );
  }
  if (declaredManager && declaredManager !== manager)
    issues.push(
      `package.json declares ${declaredManager} in packageManager. The image selects ${manager}.`,
    );
  else if (declaredVersion && declaredVersion !== info.version)
    issues.push(
      `packageManager pins ${manager}@${declaredVersion}. The image uses ${info.version ?? "the default version"}.`,
    );
  if (issues.length) {
    issues.push("Align packageManager and the root lockfile.");
    if (otherLockfiles.length) issues.push("Remove obsolete lockfiles.");
    issues.push("Run epsylon init --update.");
  }

  let problem: string | undefined;
  if (metadata.status === "unreadable") problem = `Cannot read ${lockfile}.`;
  if ("dependencies" in metadata) {
    const details = metadata.dependencies.map((name) => {
      const pin = metadata.pins.find((item) => item.name === name);
      return pin ? `${name} requested ${pin.requested}, locked ${pin.locked}` : name;
    });
    const names = details.length ? ` (${details.join(", ")})` : "";
    problem =
      metadata.status === "stale"
        ? `Stale ${lockfile}. Locked packages fail to match required root dependencies${names}.`
        : `Root dependency metadata differs between package.json and ${lockfile}${names}. Check whether npm ci accepts the resolution.`;
  }
  const commands = manager === "unknown" ? undefined : checks[manager];
  const installWarnings: string[] = [];
  if (problem && issues.length) installWarnings.push(issues.join(" "));
  if (commands && (problem || issues.length))
    installWarnings.push(
      `${problem ?? issues.join(" ")} Check in a clean copy at the ${root} with ${commands.check}. If needed, run ${commands.repair}, review the diff and repeat the check before committing.`,
    );
  return {
    summary,
    warnings: [...vercelWarnings, ...installWarnings],
    vercelWarnings,
    installWarnings,
    overrides,
    data: {
      toolchain: { ...info, ...commands, install: recipe.install, root },
      ...(overrides.length ? { vercelCommands: overrides } : {}),
    },
  };
}
