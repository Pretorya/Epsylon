import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { satisfies, valid, validRange } from "semver";
import { metadataFor } from "../detectors/lockfile.js";
import { dependencyVersion, parsePackageJson } from "../detectors/stack.js";
import { workspaceRoot } from "../detectors/workspace.js";
import type { ProgramIO } from "../io.js";
import { NpmImageError, type NpmRunner, runNpm } from "../local/npm-repair.js";
import { parseManifestYaml } from "../manifest/document.js";
import { DEFAULT_NODE_MAJOR } from "../manifest/schema.js";
import { EXIT_ERROR, EXIT_SUCCESS, writeJsonEnvelope } from "../output/json.js";
import { previewLockfile } from "./install.js";
import { applyReviewedEdit } from "./reviewed-edit.js";

const file = "package-lock.json";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function read(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync.native(path) !== path) throw Error();
  return readFileSync(path, "utf8");
}

function workspace(cwd: string) {
  if (workspaceRoot(cwd, read) !== cwd) return true;
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return true;
    const source = read(join(dir, "package.json"));
    if (source && Object.hasOwn(parsePackageJson(source), "workspaces")) return true;
    if (existsSync(join(dir, ".git")) || dirname(dir) === dir) return false;
  }
}

// The first repair profile is deliberately limited to public npm registry metadata.
// Refuse credentials and external sources before passing files to the resolver.
function publicLock(text: string) {
  const lock = JSON.parse(text, (key, value) => {
    if (/(?:^|:)_?(?:auth(?:token)?|password|token)$/i.test(key)) throw Error();
    if (
      key === "resolved" &&
      typeof value === "string" &&
      !/^https:\/\/registry\.npmjs\.org\/[\w@./%+-]+$/.test(value)
    )
      throw Error();
    const secret =
      /(?:https?:)?\/\/[^\s/]*@|(?:auth(?:token)?|password|token|signature)=|\bnpm_[a-z0-9]{20,}/i;
    if (secret.test(key) || (typeof value === "string" && secret.test(value))) throw Error();
    return value;
  });
  if (![2, 3].includes(lock.lockfileVersion) || !lock.packages?.[""]) throw Error();
  for (const entry of Object.values(lock.packages) as { resolved?: string; link?: boolean }[]) {
    if (entry.link || (entry.resolved !== undefined && typeof entry.resolved !== "string"))
      throw Error();
  }
  return lock;
}

// Per-entry changes keep nested and optional packages visible even in a minified lock.
function diff(before: Record<string, unknown>, after: Record<string, unknown>) {
  const lines = [`--- a/${file}`, `+++ b/${file}`];
  function visit(a: Record<string, unknown>, b: Record<string, unknown>, prefix: string) {
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      const prev = a[key],
        next = b[key];
      if (isDeepStrictEqual(prev, next)) continue;
      if (!prefix && (key === "packages" || key === "dependencies")) {
        visit(
          (prev ?? {}) as Record<string, unknown>,
          (next ?? {}) as Record<string, unknown>,
          `${key}/`,
        );
        continue;
      }
      lines.push(`@@ ${JSON.stringify(prefix + key)} @@`);
      if (prev !== undefined) lines.push(`-${JSON.stringify(prev)}`);
      if (next !== undefined) lines.push(`+${JSON.stringify(next)}`);
    }
  }
  visit(before, after, "");
  if (lines.length === 2) throw Error();
  return `${lines.join("\n")}\n`;
}

function inspect(app: string) {
  if (realpathSync.native(app) !== app) throw Error();
  const pkg = read(join(app, "package.json"));
  if (!pkg || !dependencyVersion(parsePackageJson(pkg), "next")) throw Error();
  const saved = read(join(app, "epsylon.yaml"));
  const root = saved === undefined ? "." : parseManifestYaml(saved).project.root;
  const manual = (reason: string) => ({ action: "manual" as const, reason });
  if (root !== "." || workspace(app))
    return manual(
      "Verify the workspace root and repair its shared lock with the workspace manager. Select a standalone npm app for automatic repair.",
    );
  const { toolchain, stack } = previewLockfile(app);
  if (toolchain.otherLockfiles.length)
    return manual(
      "Competing lockfiles prevent automatic repair. Confirm the authoritative manager manually. For a standalone public npm project only, isolate package.json and package-lock.json in a clean directory and rerun epsylon fix --lockfile offline there. Keep the originals. This manual selection is configured work.",
    );
  if (toolchain.manager !== "npm" || toolchain.lockfile !== file || toolchain.install !== "npm ci")
    return manual(
      "Only a standalone npm package-lock.json with npm ci is supported. Verify the selected manager and its frozen install manually.",
    );
  const manifest = JSON.parse(pkg);
  if (
    (manifest.packageManager && toolchain.declaredManager !== "npm") ||
    (toolchain.declaredVersion && toolchain.declaredVersion !== toolchain.version) ||
    existsSync(join(app, ".npmrc")) ||
    existsSync(join(app, "patches"))
  )
    return manual(
      "Review manager pins, project registry settings and patches manually. Use a matching npm image and a public registry project.",
    );
  const path = join(app, file);
  const lock = read(path);
  if (!lock) throw Error();
  const { metadata } = toolchain;
  if (metadata.status === "matching" || metadata.status === "metadata-mismatch")
    return {
      action: "unchanged" as const,
      reason:
        "No incompatible direct resolution found. Keep the lock and check metadata-only differences with npm ci --ignore-scripts.",
    };
  if (metadata.status !== "stale")
    return manual(
      "Review the lockfile format and dependency ranges manually. Repair requires a confirmed incompatible npm resolution.",
    );
  try {
    publicLock(lock);
    for (const section of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
      "overrides",
    ]) {
      for (const spec of Object.values(manifest[section] ?? {}))
        if (typeof spec !== "string" || !validRange(spec)) throw Error();
    }
  } catch {
    return manual(
      "Only public npm registry locks and semver dependencies are supported. Review private registry credentials, links, overrides and non-registry sources manually.",
    );
  }
  const mode = lstatSync(path).mode & 0o777;
  const node = stack.nodeVersion ?? String(DEFAULT_NODE_MAJOR);
  const inputs = { pkg, lock, node, npm: toolchain.version };
  return {
    action: "ready" as const,
    inputs,
    mode,
    manifest,
    stamp: hash([app, inputs, mode, saved, process.env.EPSYLON_NPM_IMAGE]),
  };
}

export function runLockfileFix(
  app: string,
  options: {
    json?: boolean | undefined;
    resolve?: boolean | undefined;
    allowNetwork?: boolean | undefined;
    apply?: string | undefined;
  },
  io: ProgramIO,
  run: NpmRunner = runNpm,
) {
  const { json, resolve, allowNetwork, apply } = options;
  function fail(code: string, message: string) {
    if (json)
      writeJsonEnvelope(io, { command: "fix", status: "error", errors: [{ code, message }] });
    else io.writeErr(`${message}\n`);
    return EXIT_ERROR;
  }
  const mismatch = () =>
    fail(
      "FIX_PREVIEW_MISMATCH",
      "The project, toolchain or resolved lock changed. Review a new lockfile preview.",
    );
  let stage = "inspect";
  try {
    const state = inspect(app);
    const finish = (
      action: string,
      reason: string,
      next: string,
      proposal?: { previewId: string; diff: string; npmVersion: string; verified: boolean },
      { toolchain, summary, installWarnings } = previewLockfile(app),
    ) => {
      if (json)
        writeJsonEnvelope(io, {
          command: "fix",
          status: "success",
          data: { app, file, action, reason, next, toolchain, installWarnings, ...proposal },
        });
      else
        io.writeOut(
          `${summary}\n${file} ${action}\n${reason}\n${installWarnings.map((w) => w + "\n").join("")}${proposal && !proposal.verified ? proposal.diff : ""}${next}\n`,
        );
      return EXIT_SUCCESS;
    };
    if (state.action !== "ready") {
      if (apply !== undefined) return mismatch();
      return finish(state.action, state.reason, "Run epsylon doctor to review the installation.");
    }
    const { inputs, stamp, mode, manifest } = state;
    const again = "epsylon fix --lockfile --resolve --allow-network";
    if (!resolve && apply === undefined)
      return finish(
        "manual",
        `Stale npm lock eligible for reviewed repair. Keep npm ci. Review ${inputs.npm ? `npm ${inputs.npm}` : "the bundled npm version"} in ${process.env.EPSYLON_NPM_IMAGE ? "the EPSYLON_NPM_IMAGE override" : `node:${inputs.node}-alpine`}. Resolution requires a local Docker image and network access. Scripts stay disabled.`,
        `To prepare a candidate, run ${again}`,
      );
    if (!allowNetwork)
      return fail(
        "FIX_NETWORK_REQUIRED",
        "Resolution and frozen verification require explicit --allow-network. No files changed.",
      );
    if (
      apply !== undefined &&
      (!/^[a-f0-9]{64}$/.test(apply) || !apply.startsWith(stamp.slice(0, 32)))
    )
      return mismatch();
    stage = "resolve";
    const candidate = run(inputs, "resolve");
    if (
      !valid(candidate.version) ||
      (inputs.npm && !satisfies(candidate.version, inputs.npm)) ||
      (manifest.engines?.npm && !satisfies(candidate.version, manifest.engines.npm))
    )
      throw new NpmImageError();
    const after = publicLock(candidate.lock);
    if (metadataFor(after, "npm", ".", manifest).status !== "matching") throw Error();
    const change = diff(publicLock(inputs.lock), after);
    const id = stamp.slice(0, 32) + hash([stamp, candidate.version, candidate.lock]).slice(0, 32);
    const refresh = () => {
      const now = inspect(app);
      return now.action === "ready" && now.stamp === stamp
        ? { kind: "edit" as const, id }
        : { kind: "manual" as const };
    };
    if (refresh().kind !== "edit" || (apply !== undefined && apply !== id)) return mismatch();
    const proposal = {
      previewId: id,
      diff: change,
      npmVersion: candidate.version,
      verified: false,
    };
    if (apply === undefined)
      return finish(
        "preview",
        `npm ${candidate.version} prepared a candidate without scripts. Review all package changes. Approval repeats resolution and runs a clean npm ci --ignore-scripts.`,
        `epsylon fix --lockfile --apply ${id} --allow-network`,
        proposal,
      );
    stage = "verify";
    const verified = run({ ...inputs, lock: candidate.lock, npm: candidate.version }, "verify");
    if (verified.version !== candidate.version || verified.lock !== candidate.lock) throw Error();
    if (refresh().kind !== "edit") return mismatch();
    stage = "apply";
    applyReviewedEdit(app, { file, text: candidate.lock, mode, id }, refresh);
    const current = previewLockfile(app);
    if (current.toolchain.metadata.status !== "matching") throw Error();
    return finish(
      "applied",
      `npm ${candidate.version} verified the replacement with npm ci --ignore-scripts. Dependency metadata matches.`,
      "Run epsylon plan. Review the normal install scripts before building.",
      { ...proposal, verified: true },
      current,
    );
  } catch (error) {
    if (error instanceof NpmImageError)
      return fail(
        "FIX_NPM_IMAGE",
        "Use local Docker with a pre-pulled Node image matching the selected Node and npm versions. Check EPSYLON_NPM_IMAGE.",
      );
    if (stage === "verify")
      return fail(
        "FIX_INSTALL_FAILED",
        "Clean npm ci --ignore-scripts failed or changed the candidate. Original files preserved.",
      );
    if (stage === "resolve")
      return fail(
        "FIX_RESOLUTION_FAILED",
        "Could not resolve a consistent public npm lock. Check the registry, versions and dependency constraints. Original files preserved.",
      );
    if (stage === "apply")
      return fail(
        "FIX_APPLY_FAILED",
        "Check the lockfile and permissions. Review a fresh preview.",
      );
    return fail(
      "FIX_INPUT_INVALID",
      "Check package.json, epsylon.yaml, workspace membership, lockfile and links.",
    );
  }
}
