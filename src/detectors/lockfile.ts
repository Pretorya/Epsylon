import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ManifestV1 } from "../manifest/schema.js";
import type { toolchainInput } from "./stack.js";
import { detectPackageManagerVersion, existingLockfiles, type PackageJson } from "./toolchain.js";

type Stack = ManifestV1["stack"];
type Pin = { name: string; requested: string; locked: string };
type Metadata =
  | { status: "unreadable" | "unchecked" | "matching" }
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

/** npm v2/v3 records both the root requests and the resolved packages. A changed
 * range alone does not establish that npm ci will reject the resolution. */
function npmMetadata(dir: string, file: string, pkg: PackageJson): Metadata {
  let lock: unknown;
  try {
    lock = JSON.parse(readFileSync(join(dir, file), "utf8"));
  } catch {
    return { status: "unreadable" };
  }
  if (!record(lock) || !record(lock.packages) || !record(lock.packages[""])) {
    return { status: "unchecked" };
  }
  const packages = lock.packages;
  const root = lock.packages[""];
  const changed = new Set<string>();
  const stale = new Set<string>();
  const pins: Pin[] = [];
  for (const section of sections) {
    const current = pkg[section] ?? {};
    const previous = root[section] ?? {};
    if (!record(current) || !record(previous)) return { status: "unreadable" };
    for (const name of Object.keys({ ...current, ...previous })) {
      const requested = current[name];
      const resolved = packages[`node_modules/${name}`];
      if (requested !== previous[name]) changed.add(name);
      if (section !== "dependencies" && section !== "devDependencies") continue;
      if (typeof requested !== "string" || pkg.optionalDependencies?.[name] !== undefined) continue;
      if (!resolved) stale.add(name);
      else if (
        record(resolved) &&
        typeof resolved.version === "string" &&
        /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(requested) &&
        requested !== resolved.version
      ) {
        stale.add(name);
        // Show only plain version numbers. Other specifications can contain credentials.
        if (
          pins.length < 5 &&
          /^\d+\.\d+\.\d+$/.test(requested) &&
          /^\d+\.\d+\.\d+$/.test(resolved.version)
        )
          pins.push({ name, requested, locked: resolved.version });
      }
    }
  }
  const names = stale.size ? stale : changed;
  if (!names.size) return { status: "matching" };
  // Never emit dependency specifications (they may be authenticated URLs).
  const dependencies = [...names]
    .filter((name) => /^(?:@[\w.-]+\/)?[\w.-]+$/.test(name))
    .sort()
    .slice(0, 5);
  return {
    status: stale.size ? "stale" : "metadata-mismatch",
    dependencies,
    count: names.size,
    pins: pins.filter((pin) => dependencies.includes(pin.name)),
  };
}

/** Follow the effective manifest, including user pins preserved by init --update. */
export function inspectLockfile(
  { dir, pkg, declared }: ReturnType<typeof toolchainInput>,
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
  const metadata: Metadata =
    selected && manager === "npm" ? npmMetadata(dir, selected.file, pkg) : { status: "unchecked" };
  return {
    manager,
    version: version ?? null,
    versionSource,
    declaredManager,
    declaredVersion: declared?.version ?? null,
    lockfile: selected?.file ?? null,
    otherLockfiles: others,
    ambiguous,
    metadata,
  };
}
