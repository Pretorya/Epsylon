import { lstatSync } from "node:fs";
import { join } from "node:path";
import { inspectLockfile } from "../detectors/lockfile.js";
import { toolchainInput } from "../detectors/stack.js";
import { detectPackageManager, detectToolchain } from "../detectors/toolchain.js";
import { vercelCommands } from "../detectors/vercel.js";
import { imageRecipe, packageManagerLabel, packageManagerRecipe } from "../generators/docker.js";
import { MANIFEST_FILENAME, readManifestFile } from "../manifest/document.js";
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

  const { summary, installWarnings, toolchain, skipped } = lockfileDiagnostics(
    cwd,
    manifest.stack,
    tools,
  );
  return {
    summary,
    warnings: [...vercelWarnings, ...installWarnings],
    vercelWarnings,
    installWarnings,
    skipped,
    overrides,
    data: {
      toolchain,
      ...(overrides.length ? { vercelCommands: overrides } : {}),
    },
  };
}

// A fix preview has no generated manifest. Respect a saved selection when
// available, otherwise detect just the install inputs, without invoking Git.
export function previewLockfile(cwd: string) {
  const tools = toolchainInput(cwd);
  const path = join(cwd, MANIFEST_FILENAME);
  let stack: ManifestV1["stack"] | undefined;
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
    try {
      stack = readManifestFile(path).stack;
    } catch {
      // As in doctor, invalid manifests do not override the detected manager.
    }
  }
  stack ??= {
    framework: "nextjs",
    nextVersion: null,
    packageManager: detectPackageManager(tools.dir, tools.pkg),
    ...detectToolchain(tools.dir, tools.pkg, null),
  };
  const result = lockfileDiagnostics(cwd, stack, tools);
  return { ...result, stack, installWarnings: [...result.installWarnings, ...result.skipped] };
}

function lockfileDiagnostics(
  cwd: string,
  stack: ManifestV1["stack"],
  tools: ReturnType<typeof toolchainInput>,
) {
  const recipe = packageManagerRecipe(stack);
  const info = inspectLockfile(cwd, tools, stack);
  const {
    manager,
    versionSource,
    lockfile,
    otherLockfiles,
    declaredManager,
    declaredVersion,
    manifests,
  } = info;
  const root = tools.dir === cwd ? "project root" : "workspace root";
  const tool = manager === "unknown" ? "npm fallback" : packageManagerLabel(stack);
  const source = info.version ? `from ${versionSource}` : versionSource;
  const summary = `The image runs ${recipe.install} at the ${root} using ${tool} (${source}) with ${lockfile ?? "no matching lockfile"}. Manifests: ${manifests.map((m) => m.file).join(", ")}.`;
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
    if (otherLockfiles.length) issues.push("Review competing lockfiles before removing any.");
    issues.push("Run epsylon init --update.");
  }

  const commands = manager === "unknown" ? undefined : checks[manager];
  const installWarnings: string[] = [];
  const skipped: string[] = [];
  if (manager === "unknown")
    skipped.push(
      "Unknown package manager. Confirm packageManager in package.json, review a matching root lockfile and verify a frozen install.",
    );
  if (issues.length) installWarnings.push(issues.join(" "));
  for (const { file, metadata } of manifests) {
    if (metadata.status === "unreadable") {
      installWarnings.push(`Cannot read ${lockfile}.`);
      break;
    }
    if (metadata.status === "unchecked" && lockfile) {
      const reason = {
        "unsupported-format": "Unsupported lockfile format",
        "missing-importer": "Missing pnpm importer",
        "unknown-resolution": "Unknown dependency resolution",
        "missing-lockfile": "Missing lockfile",
      }[metadata.reason];
      skipped.push(`${reason} for ${file} in ${lockfile}.`);
    }
    if (!("dependencies" in metadata)) continue;
    const details = metadata.dependencies.map((name) => {
      const pin = metadata.pins.find((item) => item.name === name);
      return pin ? `${name} requested ${pin.requested}, locked ${pin.locked}` : name;
    });
    const names = details.length ? ` (${details.join(", ")})` : "";
    installWarnings.push(
      metadata.status === "stale"
        ? `Stale ${lockfile}. Locked packages fail to match required dependencies in ${file}${names}.`
        : `Dependency metadata differs between ${file} and ${lockfile}${names}. Verify with a frozen install.`,
    );
  }
  if (commands && (installWarnings.length || skipped.length)) {
    const verify = manager === "npm" ? "npm ci --ignore-scripts" : commands.check;
    const ambiguousNpm =
      manager === "npm" && otherLockfiles.length && info.metadata.status === "stale";
    const advice = ambiguousNpm
      ? "The frozen npm ci install is blocked. Confirm the authoritative manager before any repair. Run epsylon fix --lockfile offline to review eligibility. Only a standalone public npm lock with no competing lockfiles can qualify. Resolution and verification require explicit --allow-network. In a clean npm copy, check with npm ci --dry-run --ignore-scripts. For an approved npm install --package-lock-only --ignore-scripts resolution, review the diff and verify with npm ci --ignore-scripts."
      : `Check in a clean copy at the ${root} with ${commands.check}. If needed, run ${commands.repair}, review the diff and verify with ${verify} before committing.`;
    const messages = installWarnings.length ? installWarnings : skipped;
    messages[messages.length - 1] += ` ${advice}`;
  }
  return {
    summary,
    installWarnings,
    skipped,
    toolchain: { ...info, ...commands, install: recipe.install, root },
  };
}
