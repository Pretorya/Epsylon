import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { ManifestV1 } from "../manifest/schema.js";

/** JSON envelope code when the repository is outside the Next.js MVP (ADR-0006). */
export const UNSUPPORTED_STACK = "UNSUPPORTED_STACK";

export type StackFragment = Pick<ManifestV1, "project" | "stack">;

export class UnsupportedStackError extends Error {
  readonly code = UNSUPPORTED_STACK;
  readonly detectedFramework?: string;

  constructor(message: string, detectedFramework?: string) {
    super(message);
    this.name = "UnsupportedStackError";
    if (detectedFramework !== undefined) {
      this.detectedFramework = detectedFramework;
    }
  }
}

const PACKAGE_MANAGERS = ["npm", "pnpm", "yarn", "bun"] as const;
type PackageManager = ManifestV1["stack"]["packageManager"];

/** First existing lockfile wins. `package.json#packageManager` is only a fallback. */
const LOCKFILES: readonly { file: string; manager: PackageManager }[] = [
  { file: "pnpm-lock.yaml", manager: "pnpm" },
  { file: "package-lock.json", manager: "npm" },
  { file: "npm-shrinkwrap.json", manager: "npm" },
  { file: "yarn.lock", manager: "yarn" },
  { file: "bun.lock", manager: "bun" },
  { file: "bun.lockb", manager: "bun" },
];

const OTHER_FRAMEWORKS: readonly { id: string; packages: readonly string[] }[] = [
  { id: "remix", packages: ["remix", "@remix-run/react", "@remix-run/node"] },
  { id: "astro", packages: ["astro"] },
  { id: "nuxt", packages: ["nuxt"] },
  { id: "sveltekit", packages: ["@sveltejs/kit"] },
  { id: "gatsby", packages: ["gatsby"] },
];

interface PackageJson {
  name?: unknown;
  packageManager?: unknown;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
}

/**
 * Reads `project` and `stack` from a user repository.
 * `project.root` is `.` because the manifest describes the directory that was analysed.
 */
export function detectStack(cwd: string): StackFragment {
  const root = resolve(cwd);
  if (!existsSync(root)) {
    throw new Error(`directory not found: ${root}`);
  }

  const pkg = readPackageJson(root);
  if (pkg === undefined) {
    throw new UnsupportedStackError("This repository is not a Next.js app (no package.json).");
  }

  const nextVersion = dependencyVersion(pkg, "next");
  if (nextVersion === undefined && !hasDependency(pkg, "next")) {
    const detectedFramework = otherFramework(pkg);
    const suffix = detectedFramework === undefined ? "" : ` (detected ${detectedFramework})`;
    throw new UnsupportedStackError(
      `This repository is not a Next.js app${suffix}.`,
      detectedFramework,
    );
  }

  return {
    project: {
      name: projectName(pkg, root),
      root: ".",
    },
    stack: {
      framework: "nextjs",
      nextVersion: nextVersion ?? null,
      packageManager: packageManager(root, pkg),
    },
  };
}

function readPackageJson(cwd: string): PackageJson | undefined {
  let text: string;
  try {
    text = readFileSync(join(cwd, "package.json"), "utf8");
  } catch (error) {
    if (isEnoent(error)) {
      return undefined;
    }
    throw error;
  }

  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new UnsupportedStackError(
      "This repository is not a Next.js app (package.json is not valid JSON).",
    );
  }
  if (!isRecord(value)) {
    throw new UnsupportedStackError(
      "This repository is not a Next.js app (package.json is not an object).",
    );
  }
  return value;
}

function projectName(pkg: PackageJson, cwd: string): string {
  if (typeof pkg.name === "string" && pkg.name.trim().length > 0) {
    return pkg.name;
  }
  return basename(cwd);
}

function packageManager(cwd: string, pkg: PackageJson): PackageManager {
  for (const lockfile of LOCKFILES) {
    if (existsSync(join(cwd, lockfile.file))) {
      return lockfile.manager;
    }
  }

  if (typeof pkg.packageManager === "string") {
    const declared = PACKAGE_MANAGERS.find(
      (manager) =>
        pkg.packageManager === manager || (pkg.packageManager as string).startsWith(`${manager}@`),
    );
    if (declared !== undefined) {
      return declared;
    }
  }

  return "unknown";
}

function dependencyVersion(pkg: PackageJson, name: string): string | undefined {
  for (const field of [pkg.dependencies, pkg.devDependencies]) {
    const version = field?.[name];
    if (typeof version === "string" && version.length > 0) {
      return version;
    }
  }
  return undefined;
}

function hasDependency(pkg: PackageJson, name: string): boolean {
  return [pkg.dependencies, pkg.devDependencies].some(
    (field) => field !== undefined && Object.hasOwn(field, name),
  );
}

function otherFramework(pkg: PackageJson): string | undefined {
  for (const framework of OTHER_FRAMEWORKS) {
    if (framework.packages.some((name) => hasDependency(pkg, name))) {
      return framework.id;
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is PackageJson {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
