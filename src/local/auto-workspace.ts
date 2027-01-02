import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  type Stats,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import ignore from "ignore";
import { workspaceRoot } from "../detectors/workspace.js";
import { BuildError } from "./docker.js";

const excluded = new Set([
  ".aws",
  ".azure",
  ".bash_history",
  ".cache",
  ".config",
  ".direnv",
  ".docker",
  ".epsylon",
  ".eslintcache",
  ".gcloud",
  ".git",
  ".git-credentials",
  ".gitconfig",
  ".gnupg",
  ".gradle",
  ".hg",
  ".kube",
  ".netlify",
  ".netrc",
  ".next",
  ".npm",
  ".npmrc",
  ".nuxt",
  ".nx",
  ".output",
  ".parcel-cache",
  ".pgpass",
  ".pnpm",
  ".pnpm-store",
  ".pypirc",
  ".secrets",
  ".ssh",
  ".svn",
  ".turbo",
  ".vault",
  ".vercel",
  ".yarn",
  ".yarnrc",
  ".yarnrc.yml",
  ".zsh_history",
  "_netrc",
  "auth.json",
  "build",
  "coverage",
  "credentials",
  "dist",
  "node_modules",
  "out",
  "secrets",
]);
function omit(name: string) {
  return (
    excluded.has(name.toLowerCase()) ||
    /^(?:\.env|id_(?:rsa|dsa|ecdsa|ed25519)|(?:service[-_]?account|credentials|secrets?).*\.json$)|\.(?:pem|p12|pfx|key|jks|log|tsbuildinfo)$/i.test(
      name,
    )
  );
}

function unsafe(): never {
  throw new BuildError(
    "WORKSPACE_UNSAFE",
    "Check the workspace, ignore rules and links. Use regular files and relative links within the copied tree.",
  );
}

function inside(root: string, path: string) {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`);
}

function readRules(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1) unsafe();
  return readFileSync(path, "utf8");
}

type Rules = { dir: string; matcher: ignore.Ignore }[];
function ignored(path: string, directory: boolean, rules: Rules) {
  for (const { dir, matcher } of rules) {
    const result = matcher.test(relative(dir, path).split(sep).join("/") + (directory ? "/" : ""));
    if (result.ignored || result.unignored) return result.ignored;
  }
  return false;
}

// Hash exactly the bytes sent to the copy, without loading large assets into memory.
function fileHash(path: string, stat: Stats, buffer: Buffer, dest?: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = fstatSync(fd);
    if (
      !current.isFile() ||
      current.nlink !== 1 ||
      current.ino !== stat.ino ||
      current.dev !== stat.dev
    )
      unsafe();
    const hash = createHash("sha256");
    const output = dest ? openSync(dest, "wx") : undefined;
    try {
      for (let n = readSync(fd, buffer); n; n = readSync(fd, buffer)) {
        const chunk = buffer.subarray(0, n);
        hash.update(chunk);
        if (output !== undefined) writeFileSync(output, chunk);
      }
    } finally {
      if (output !== undefined) closeSync(output);
    }
    if (dest) chmodSync(dest, stat.mode & 0o777);
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

type Directory = { path: string; mode: number; stat: Stats };
function snapshot(root: string, dest?: string, directories: Directory[] = []) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(65536);
  const links: { path: string; target: string }[] = [];
  const included = new Set<string>();
  function visit(path: string, rules: Rules) {
    const name = relative(root, path);
    const copy = dest && join(dest, name);
    const stat = lstatSync(path);
    const skip = name && ignored(path, stat.isDirectory(), rules);
    if (name === ".dockerignore" && (skip || !stat.isFile())) unsafe();
    if (skip && /^next\.config\.[cm]?[jt]s$/.test(basename(path)))
      throw new BuildError(
        "AUTO_CONFIG_UNSAFE",
        "Remove the ignore rule hiding a Next.js configuration before building.",
      );
    if (skip) return;
    hash.update(JSON.stringify([name, stat.mode]));
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(path);
      if (isAbsolute(target) || !inside(root, resolve(dirname(path), target))) unsafe();
      links.push({ path, target });
      hash.update(JSON.stringify(target));
      return;
    }
    included.add(path);
    if (!stat.isDirectory()) {
      if (!stat.isFile() || stat.nlink !== 1) unsafe();
      hash.update(fileHash(path, stat, buffer, copy));
      return;
    }
    if (realpathSync(path) !== path) unsafe();
    if (copy) {
      mkdirSync(copy);
      directories.push({ path: copy, mode: stat.mode & 0o777, stat: lstatSync(copy) });
    }
    const patterns = readRules(join(path, ".gitignore"));
    const nested = patterns
      ? [{ dir: path, matcher: ignore({ ignorecase: false }).add(patterns) }, ...rules]
      : rules;
    for (const entry of readdirSync(path).sort()) {
      if (!omit(entry)) visit(join(path, entry), nested);
    }
  }
  visit(root, []);
  // Resolve each component against real, included entries. Reject chains,
  // cycles and links that would become dangling or change meaning in the copy.
  for (const { path, target } of links) {
    let current = dirname(path);
    for (const part of target.split(sep)) {
      current = resolve(current, part);
      if (!included.has(current)) unsafe();
    }
    if (inside(current, path) || realpathSync(path) !== current) unsafe();
    if (dest) symlinkSync(target, join(dest, relative(root, path)));
  }
  for (const dir of directories.toReversed()) chmodSync(dir.path, dir.mode);
  return hash.digest("hex");
}

function sameDirectory(path: string, owned: Stats | undefined) {
  const stat = lstatSync(path);
  return stat.isDirectory() && stat.dev === owned?.dev && stat.ino === owned.ino;
}

export type WorkspaceResult<T> = {
  value?: T;
  error?: BuildError;
  integrity: "unchecked" | "unchanged" | "changed";
  cleanupFailures: string[];
};

export async function withAutoWorkspace<T>(
  cwd: string,
  signal: AbortSignal,
  operation: (copy: string) => Promise<T>,
  envFile?: string,
): Promise<WorkspaceResult<T>> {
  const result: WorkspaceResult<T> = { integrity: "unchecked", cleanupFailures: [] };
  let temp: string | undefined;
  let owned: Stats | undefined;
  const directories: Directory[] = [];
  let root: string | undefined;
  let initial: string | undefined;
  try {
    signal.throwIfAborted();
    const app = realpathSync(cwd);
    root = workspaceRoot(app, readRules);
    // Validate against the original context before copying. The private
    // file will always look external to prepareBuild in the temporary tree.
    if (envFile !== undefined) {
      let file: string;
      try {
        file = realpathSync(envFile);
      } catch {
        throw new BuildError(
          "INPUT_INVALID",
          "Check that --env-file points to a readable dotenv file.",
        );
      }
      if (inside(root, file) && !basename(file).startsWith(".env"))
        throw new BuildError(
          "INPUT_INVALID",
          "Use a .env* file or keep --env-file outside the source workspace.",
        );
    }
    const base = realpathSync(tmpdir());
    if (inside(root, base)) unsafe();
    temp = mkdtempSync(join(base, "epsylon-auto-"));
    owned = lstatSync(temp);
    // Stop workspace discovery above the isolated context.
    mkdirSync(join(temp, ".git"));
    const context = join(temp, "source");
    initial = snapshot(root, context, directories);
    const copy = join(context, relative(root, app));
    if (workspaceRoot(realpathSync(copy)) !== context) unsafe();
    signal.throwIfAborted();
    result.value = await operation(copy);
  } catch (error) {
    result.error =
      error instanceof BuildError
        ? error
        : new BuildError(
            "WORKSPACE_FAILED",
            "Could not prepare or process the temporary workspace.",
          );
  } finally {
    if (temp) {
      try {
        if (!sameDirectory(temp, owned)) unsafe();
        // Restore access only to our own read-only copies, parents first.
        for (const dir of directories) {
          if ((dir.mode & 0o700) === 0o700) continue;
          if (realpathSync(dir.path) !== dir.path || !sameDirectory(dir.path, dir.stat)) unsafe();
          chmodSync(dir.path, 0o700);
        }
        rmSync(temp, { recursive: true, maxRetries: 2 });
      } catch {
        result.cleanupFailures.push(basename(temp));
      }
    }
    if (root && initial) {
      try {
        result.integrity = snapshot(root) === initial ? "unchanged" : "changed";
      } catch {
        result.integrity = "changed";
      }
    }
    if (result.integrity === "changed" || result.cleanupFailures.length || signal.aborted)
      delete result.value;
    if (signal.aborted) result.error = new BuildError("CANCELLED", "Local build was cancelled.");
  }
  return result;
}
