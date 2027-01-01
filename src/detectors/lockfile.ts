import { lstatSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { satisfies, valid, validRange } from "semver";
import { parseDocument } from "yaml";
import type { ManifestV1 } from "../manifest/schema.js";
import type { toolchainInput } from "./stack.js";
import { detectPackageManagerVersion, existingLockfiles, type PackageJson } from "./toolchain.js";

type Stack = ManifestV1["stack"];
type Pin = { name: string; requested: string; locked: string };
type Metadata =
  | { status: "unreadable" | "matching" }
  | {
      status: "unchecked";
      reason: "unsupported-format" | "unknown-resolution" | "missing-lockfile" | "missing-importer";
    }
  | { status: "stale" | "metadata-mismatch"; dependencies: string[]; count: number; pins: Pin[] };
const sections = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// npm stores the request on the root and the version in node_modules.
// pnpm groups them by importer, optionally suffixing a version with its peer set.
function compare(
  pkg: PackageJson,
  owner: Record<string, unknown>,
  npmPackages?: Record<string, unknown>,
): Metadata {
  const changed = new Set<string>();
  const stale = new Set<string>();
  const pins: Pin[] = [];
  let unknown = false;
  for (const section of sections) {
    if (!npmPackages && section === "peerDependencies") continue;
    const current = pkg[section] ?? {};
    const previous = owner[section] ?? {};
    if (!record(current) || !record(previous)) return { status: "unreadable" };
    for (const name of Object.keys({ ...current, ...previous })) {
      const requested = current[name];
      const entry = previous[name];
      const specifier = !npmPackages && record(entry) ? entry.specifier : entry;
      const resolved = npmPackages ? npmPackages[`node_modules/${name}`] : entry;
      if (requested !== specifier) changed.add(name);
      if (section !== "dependencies" && section !== "devDependencies") continue;
      if (requested === undefined || pkg.optionalDependencies?.[name] !== undefined) continue;
      if (resolved === undefined) {
        stale.add(name);
        continue;
      }
      if (typeof requested !== "string" || !validRange(requested)) {
        unknown = true;
        continue;
      }
      const version = record(resolved) ? resolved.version : undefined;
      const locked =
        typeof version === "string" ? (npmPackages ? version : version.split("(")[0]) : undefined;
      if (!locked || !valid(locked)) {
        unknown = true;
        continue;
      }
      if (!satisfies(locked, requested)) {
        stale.add(name);
        // Never echo URLs, peer suffixes, registry settings or arbitrary tags.
        if (/^[\d.vxX*~^=<>| -]+$/.test(requested) && /^\d+\.\d+\.\d+$/.test(locked))
          pins.push({ name, requested, locked });
      }
    }
  }
  const names = stale.size ? stale : changed;
  if (!names.size)
    return unknown ? { status: "unchecked", reason: "unknown-resolution" } : { status: "matching" };
  const dependencies = [...names]
    .filter((name) => /^(?:@[\w.-]+\/)?[\w.-]+$/.test(name))
    .sort()
    .slice(0, 5);
  return {
    status: stale.size ? "stale" : "metadata-mismatch",
    dependencies,
    count: names.size,
    pins: pins.filter((pin) => dependencies.includes(pin.name)).slice(0, 5),
  };
}

export function metadataFor(
  lock: unknown,
  manager: Stack["packageManager"],
  path: string,
  pkg: PackageJson,
): Metadata {
  const unsupported = { status: "unchecked", reason: "unsupported-format" } as const;
  if (!record(lock)) return unsupported;
  if (manager === "npm") {
    if (
      path !== "." ||
      (lock.lockfileVersion !== undefined && ![2, 3].includes(Number(lock.lockfileVersion))) ||
      !record(lock.packages) ||
      !record(lock.packages[""])
    )
      return unsupported;
    return compare(pkg, lock.packages[""], lock.packages);
  }
  if (manager !== "pnpm" || !["9.0", "9"].includes(String(lock.lockfileVersion)))
    return unsupported;
  const importer = record(lock.importers) ? lock.importers[path] : undefined;
  if (!record(importer)) return { status: "unchecked", reason: "missing-importer" };
  return compare(pkg, importer);
}

function readLock(dir: string, file: string, manager: Stack["packageManager"]): unknown {
  if (manager !== "pnpm" && manager !== "npm") return;
  const path = join(dir, file);
  if (!lstatSync(path).isFile()) throw Error();
  const text = readFileSync(path, "utf8");
  if (manager === "npm") return JSON.parse(text);
  // Silent parsing can recover a partial importer even from a broken lockfile.
  const document = parseDocument(text, { logLevel: "silent" });
  if (document.errors.length) throw Error();
  return document.toJS();
}

/** Follow the effective manifest, including user pins preserved by init --update. */
export function inspectLockfile(
  cwd: string,
  { dir, pkg, app, declared }: ReturnType<typeof toolchainInput>,
  stack: Stack,
) {
  const { packageManager: manager, packageManagerVersion: version } = stack;
  const detected = detectPackageManagerVersion(dir, pkg, manager);
  const versionSource =
    version === undefined
      ? "image default"
      : version === detected.version
        ? detected.source
        : "epsylon.yaml";
  const declaredManager = declared?.manager ?? null;
  const files = existingLockfiles(dir);
  const npmFile = stack.installFiles?.includes("npm-shrinkwrap.json")
    ? "npm-shrinkwrap.json"
    : "package-lock.json";
  const selected = files.find(
    (item) => item.manager === manager && (manager !== "npm" || item.file === npmFile),
  );
  const others = files.filter((item) => item !== selected).map((item) => item.file);
  const ambiguous =
    selected !== undefined &&
    files.some((item) => item.manager !== manager) &&
    declaredManager !== manager;
  const member = relative(dir, cwd).split(sep).join("/");
  const owners = [{ path: ".", pkg }];
  if (member && app && manager === "pnpm") owners.push({ path: member, pkg: app });
  let lock: unknown;
  let unreadable = false;
  if (selected) {
    try {
      lock = readLock(dir, selected.file, manager);
    } catch {
      unreadable = true;
    }
  }
  const manifests = owners.map(({ path, pkg }) => {
    const metadata: Metadata = !selected
      ? { status: "unchecked", reason: "missing-lockfile" }
      : unreadable
        ? { status: "unreadable" }
        : metadataFor(lock, manager, path, pkg);
    return { file: path === "." ? "package.json" : `${path}/package.json`, metadata };
  });
  // Keep the original aggregate status for CLI consumers, with per-file detail alongside it.
  const severity = { matching: 0, unchecked: 1, "metadata-mismatch": 2, stale: 3, unreadable: 4 };
  const metadata = manifests
    .map((m) => m.metadata)
    .reduce((a, b) => (severity[a.status] >= severity[b.status] ? a : b));
  return {
    manager,
    version: version ?? null,
    versionSource,
    declaredManager,
    declaredVersion: declared?.version ?? null,
    lockfile: selected?.file ?? null,
    otherLockfiles: others,
    ambiguous,
    manifests,
    metadata,
  };
}
