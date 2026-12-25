import { existsSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import type { ManifestV1 } from "../manifest/schema.js";
import { detectPackageManager, detectToolchain, type PackageJson } from "./toolchain.js";
import { workspaceMembers, workspaceRoot } from "./workspace.js";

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

const OTHER_FRAMEWORKS: readonly { id: string; packages: readonly string[] }[] = [
  { id: "remix", packages: ["remix", "@remix-run/react", "@remix-run/node"] },
  { id: "astro", packages: ["astro"] },
  { id: "nuxt", packages: ["nuxt"] },
  { id: "sveltekit", packages: ["@sveltejs/kit"] },
  { id: "gatsby", packages: ["gatsby"] },
];

/** Only a workspace root without its own Next.js app needs an explicit choice. */
export function workspaceApps(cwd: string): string[] {
  if (
    !existsSync(join(cwd, "pnpm-workspace.yaml")) ||
    hasDependency(readPackageJson(cwd) ?? {}, "next")
  )
    return [];
  return workspaceMembers(cwd).filter((path) =>
    hasDependency(readPackageJson(join(cwd, path)) ?? {}, "next"),
  );
}

/** The root owns the lockfile and package manager. The app can constrain Node.js. */
export function toolchainInput(cwd: string) {
  const dir = workspaceRoot(cwd);
  const app = readPackageJson(cwd);
  const pkg = (dir === resolve(cwd) ? app : readPackageJson(dir)) ?? {};
  if (dir !== resolve(cwd)) {
    const engines = app?.engines;
    if (isRecord(engines) && typeof engines.node === "string")
      pkg.engines = { ...(isRecord(pkg.engines) ? pkg.engines : {}), node: engines.node };
    pkg.packageManager ??= "pnpm";
  }
  return { dir, pkg, app };
}

/** All other detection stays local to the selected application. */
export function detectStack(cwd: string, tools = toolchainInput(cwd)): StackFragment {
  const root = resolve(cwd);
  if (!existsSync(root)) {
    throw new Error(`directory not found: ${root}`);
  }

  const pkg = tools.app;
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
      root: relative(tools.dir, root).split(sep).join("/") || ".",
    },
    stack: {
      framework: "nextjs",
      nextVersion: nextVersion ?? null,
      packageManager: detectPackageManager(tools.dir, tools.pkg),
      ...detectToolchain(tools.dir, tools.pkg),
    },
  };
}

/** `package.json` of the repository; `undefined` when there is none. */
export function readPackageJson(cwd: string): PackageJson | undefined {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
