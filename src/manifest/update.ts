import { isPlatformVariable } from "./environment.js";
import type { ManifestV1 } from "./schema.js";

/**
 * Merge rules for `epsylon init --update` (ADR-0010). Pure: takes the manifest on disk and a
 * fresh detection, returns the merged manifest and what changed. The caller validates and writes.
 */

export type ManifestChangeAction = "added" | "removed" | "changed";

export interface ManifestChange {
  /** JSON Pointer of the field, like `/vercel/crons`. */
  path: string;
  action: ManifestChangeAction;
  /** List entry the change is about (a variable name, a cron path, a redirect source). */
  item?: string;
  /** Replaced scalar, before and after. */
  from?: string | boolean | null;
  to?: string | boolean | null;
}

/** A list entry no longer detected but kept in the manifest. */
export interface ManifestKept {
  path: string;
  item: string;
}

export interface ManifestUpdate {
  manifest: ManifestV1;
  changes: ManifestChange[];
  kept: ManifestKept[];
  /** Field paths whose value differs from the existing manifest, for the YAML writer. */
  changedPaths: string[][];
}

export interface UpdateOptions {
  /**
   * `false` when `vercel.json` is missing or unreadable. `vercel.crons` and `vercel.routing.*`
   * are then kept, so a deleted `vercel.json` does not remove every cron task.
   */
  vercelConfigReadable: boolean;
  /** `true` when the repository allows this existing version, which the user may have chosen. */
  acceptsVersion: (field: VersionField, version: string) => boolean;
  /** `true` when a path of `stack.installFiles` is in the repository. */
  fileExists: (path: string) => boolean;
}

export type VersionField = "packageManagerVersion" | "nodeVersion";

type Scalar = string | boolean | null;

/** Detected scalars. A value in `empty` means "not found" and never replaces an existing one. */
const SCALARS: readonly { path: string[]; empty: readonly Scalar[] }[] = [
  // A workspace member needs its detected path even when upgrading an older app-local manifest.
  { path: ["project", "root"], empty: ["."] },
  { path: ["stack", "framework"], empty: [] },
  { path: ["stack", "nextVersion"], empty: [null] },
  { path: ["stack", "packageManager"], empty: ["unknown"] },
  { path: ["database", "postgres", "detected"], empty: [] },
  { path: ["vercel", "projectDetected"], empty: [] },
  { path: ["vercel", "edge", "middleware"], empty: [] },
  { path: ["vercel", "images", "usesNextImage"], empty: [] },
  { path: ["vercel", "cache", "unstableCache"], empty: [] },
];

/** Lists copied from a source the user edits elsewhere: the repository wins. */
const MIRRORS: readonly { path: string[]; key: (item: unknown) => string; vercelJson: boolean }[] =
  [
    { path: ["vercel", "crons"], key: field("path"), vercelJson: true },
    { path: ["vercel", "routing", "redirects"], key: field("source"), vercelJson: true },
    { path: ["vercel", "routing", "headers"], key: field("source"), vercelJson: true },
    { path: ["vercel", "routing", "rewrites"], key: field("source"), vercelJson: true },
    { path: ["vercel", "vendorServices"], key: field("package"), vercelJson: false },
    { path: ["vercel", "edge", "edgeRoutes"], key: String, vercelJson: false },
    { path: ["vercel", "edge", "middlewareFiles"], key: String, vercelJson: false },
    { path: ["vercel", "cache", "isrSignals"], key: String, vercelJson: false },
    { path: ["database", "postgres", "hints", "envVarNames"], key: String, vercelJson: false },
    { path: ["environment", "vercelVariables"], key: String, vercelJson: false },
  ];

const VARIABLES_PATH = ["environment", "variables"];
const OBJECT_STORAGE_PATH = ["compliance", "objectStorage"];
const INSTALL_FILES_PATH = ["stack", "installFiles"];

export function updateManifest(
  existing: ManifestV1,
  detected: ManifestV1,
  options: UpdateOptions,
): ManifestUpdate {
  const manifest = structuredClone(existing);
  const changes: ManifestChange[] = [];
  const kept: ManifestKept[] = [];
  const changedPaths: string[][] = [];

  for (const { path, empty } of SCALARS) {
    const before = getIn(existing, path) as Scalar;
    const after = getIn(detected, path) as Scalar;
    // An explicit migration command still needs its managed database, even with no code hints.
    if (
      path[0] === "database" &&
      path.at(-1) === "detected" &&
      existing.database.migrations &&
      after === false
    )
      continue;
    if (after === before || empty.includes(after)) {
      continue;
    }
    setIn(manifest, path, after);
    changes.push({ path: pointer(path), action: "changed", from: before, to: after });
    changedPaths.push(path);
  }

  for (const field of ["packageManagerVersion", "nodeVersion"] as const) {
    const before = existing.stack[field];
    const after = mergeVersion(existing, detected, field, options);
    if (after === before) {
      continue;
    }
    if (after === undefined) {
      delete manifest.stack[field];
    } else {
      manifest.stack[field] = after;
    }
    changes.push({
      path: pointer(["stack", field]),
      action: before === undefined ? "added" : after === undefined ? "removed" : "changed",
      ...(before === undefined ? {} : { from: before }),
      ...(after === undefined ? {} : { to: after }),
    });
    changedPaths.push(["stack", field]);
  }

  // The user may add a file the install needs, so an entry stays while the repository has it.
  const filesBefore = existing.stack.installFiles ?? [];
  const filesAfter = [
    ...new Set([...filesBefore.filter(options.fileExists), ...(detected.stack.installFiles ?? [])]),
  ];
  if (!sameJson(filesBefore, filesAfter)) {
    if (filesAfter.length === 0) {
      delete manifest.stack.installFiles;
    } else {
      manifest.stack.installFiles = filesAfter;
    }
    changes.push(...diffList(pointer(INSTALL_FILES_PATH), filesBefore, filesAfter, String));
    changedPaths.push(INSTALL_FILES_PATH);
  }

  // Generated from the selected app's dependency graph. Drop stale entries after a hook or dependency changes.
  const generators = detected.stack.prismaGenerators ?? [];
  const previous = existing.stack.prismaGenerators ?? [];
  if (!sameJson(previous, generators)) {
    const path = ["stack", "prismaGenerators"];
    if (generators.length) manifest.stack.prismaGenerators = generators;
    else delete manifest.stack.prismaGenerators;
    changes.push(...diffList(pointer(path), previous, generators, String));
    changedPaths.push(path);
  }

  if (existing.database.migrations === undefined && detected.database.migrations != null) {
    const path = ["database", "migrations"];
    manifest.database.migrations = detected.database.migrations;
    changes.push({ path: pointer(path), action: "added" });
    changedPaths.push(path);
  }

  const accelerate = detected.database.prismaAccelerate;
  if (existing.database.prismaAccelerate !== accelerate) {
    const path = ["database", "prismaAccelerate"];
    if (accelerate === undefined) delete manifest.database.prismaAccelerate;
    else manifest.database.prismaAccelerate = accelerate;
    changes.push({ path: pointer(path), action: accelerate === undefined ? "removed" : "added" });
    changedPaths.push(path);
  }

  for (const { path, key, vercelJson } of MIRRORS) {
    if (vercelJson && !options.vercelConfigReadable) {
      continue;
    }
    const before = getIn(existing, path) as unknown[] | undefined;
    const after = (getIn(detected, path) as unknown[] | undefined) ?? [];
    // Leave absent optional lists out when the scan has no entries.
    if (before === undefined && after.length === 0) {
      continue;
    }
    if (sameJson(before ?? [], after)) {
      continue;
    }
    setIn(manifest, path, after);
    changes.push(...diffList(pointer(path), before ?? [], after, key));
    changedPaths.push(path);
  }

  const variables = mergeVariables(existing, detected, manifest.vercel.crons.length > 0);
  if (!sameJson(existing.environment.variables, variables.list)) {
    manifest.environment.variables = variables.list;
    changedPaths.push(VARIABLES_PATH);
  }
  const variablesPath = pointer(VARIABLES_PATH);
  for (const name of variables.removed) {
    changes.push({ path: variablesPath, action: "removed", item: name });
  }
  for (const name of variables.added) {
    changes.push({ path: variablesPath, action: "added", item: name });
  }
  for (const name of variables.notDetected) {
    kept.push({ path: variablesPath, item: name });
  }

  // `compliance` is the user's, except a block detection asks for and the manifest does not have
  // yet: it arrives undeclared (`region: null`), and a declared one is never touched.
  const asked = detected.compliance.objectStorage;
  if (asked !== undefined && existing.compliance.objectStorage === undefined) {
    manifest.compliance.objectStorage = structuredClone(asked);
    changes.push({ path: pointer(OBJECT_STORAGE_PATH), action: "added" });
    changedPaths.push(OBJECT_STORAGE_PATH);
  }

  return { manifest, changes, kept, changedPaths };
}

/**
 * An existing version stays while the repository allows it. It goes when it belongs to another
 * package manager, and is replaced when the repository now asks for something else.
 */
function mergeVersion(
  existing: ManifestV1,
  detected: ManifestV1,
  field: VersionField,
  options: UpdateOptions,
): string | undefined {
  const before = existing.stack[field];
  const after = detected.stack[field];
  const manager = detected.stack.packageManager;
  if (
    field === "packageManagerVersion" &&
    manager !== "unknown" &&
    manager !== existing.stack.packageManager
  ) {
    return after;
  }
  if (before === undefined) {
    return after;
  }
  return after === undefined || options.acceptsVersion(field, before) ? before : after;
}

/**
 * Existing entries stay as written; new names are added with the detected flags. `CRON_SECRET`
 * counts as detected while the merged manifest has crons, even if `vercel.json` was not read.
 */
function mergeVariables(existing: ManifestV1, detected: ManifestV1, hasCrons: boolean) {
  const current = existing.environment.variables.filter(({ name }) => !isPlatformVariable(name));
  const known = new Set(current.map((variable) => variable.name));
  const found = new Set(detected.environment.variables.map((variable) => variable.name));
  if (hasCrons) {
    found.add("CRON_SECRET");
  }
  const additions = detected.environment.variables.filter((variable) => !known.has(variable.name));
  // Keep the operator's ordering on a no-op. A sort alone would rewrite
  // the YAML even though the dry run reports no changes.
  const list =
    additions.length || current.length !== existing.environment.variables.length
      ? [...current, ...additions].sort((a, b) => compare(a.name, b.name))
      : current;
  return {
    list,
    removed: existing.environment.variables
      .filter(({ name }) => isPlatformVariable(name))
      .map(({ name }) => name),
    added: additions.map((variable) => variable.name),
    notDetected: current.filter((variable) => !found.has(variable.name)).map((v) => v.name),
  };
}

function diffList(
  path: string,
  before: readonly unknown[],
  after: readonly unknown[],
  key: (item: unknown) => string,
): ManifestChange[] {
  const oldByKey = byKey(before, key);
  const newByKey = byKey(after, key);
  const changes: ManifestChange[] = [];
  for (const [item, value] of newByKey) {
    const previous = oldByKey.get(item);
    if (previous === undefined) {
      changes.push({ path, action: "added", item });
    } else if (!sameJson(previous, value)) {
      changes.push({ path, action: "changed", item });
    }
  }
  for (const item of oldByKey.keys()) {
    if (!newByKey.has(item)) {
      changes.push({ path, action: "removed", item });
    }
  }
  // Same entries, other order or duplicates: still a change to the list.
  return changes.length > 0 ? changes : [{ path, action: "changed" }];
}

function byKey(items: readonly unknown[], key: (item: unknown) => string): Map<string, unknown> {
  const map = new Map<string, unknown>();
  for (const item of items) {
    const name = key(item);
    if (!map.has(name)) {
      map.set(name, item);
    }
  }
  return map;
}

function field(name: string): (item: unknown) => string {
  return (item) => {
    if (typeof item === "object" && item !== null && !Array.isArray(item)) {
      const value = (item as Record<string, unknown>)[name];
      if (typeof value === "string") {
        return value;
      }
    }
    return JSON.stringify(item);
  };
}

function getIn(value: unknown, path: readonly string[]): unknown {
  let current = value;
  for (const segment of path) {
    if (typeof current !== "object" || current === null) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function setIn(value: unknown, path: readonly string[], next: unknown): void {
  let current = value as Record<string, unknown>;
  for (const segment of path.slice(0, -1)) {
    current = current[segment] as Record<string, unknown>;
  }
  current[path[path.length - 1] as string] = structuredClone(next);
}

function pointer(path: readonly string[]): string {
  return `/${path.join("/")}`;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
