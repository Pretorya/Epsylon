import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_NODE_MAJOR, type ManifestV1 } from "../manifest/schema.js";

/**
 * Which package manager, which version of it and which Node.js the image needs (#193). The image
 * must install with the tools the project uses: the latest pnpm refuses an older lockfile, and
 * Vercel picks its versions from the same files.
 */

type Stack = ManifestV1["stack"];
type PackageManager = Stack["packageManager"];

export interface PackageJson {
  name?: unknown;
  packageManager?: unknown;
  engines?: unknown;
  scripts?: { postinstall?: unknown; build?: unknown };
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
  peerDependencies?: Record<string, unknown>;
}

export interface Lockfile {
  file: string;
  manager: PackageManager;
}

const PACKAGE_MANAGERS = ["npm", "pnpm", "yarn", "bun"] as const;

/** First existing lockfile wins, unless `package.json#packageManager` names another one. */
const LOCKFILES: readonly Lockfile[] = [
  { file: "pnpm-lock.yaml", manager: "pnpm" },
  { file: "npm-shrinkwrap.json", manager: "npm" },
  { file: "package-lock.json", manager: "npm" },
  { file: "yarn.lock", manager: "yarn" },
  { file: "bun.lock", manager: "bun" },
  { file: "bun.lockb", manager: "bun" },
];

/** Read by the package manager during the install, when the repository has them. */
const INSTALL_FILES = [".npmrc", "patches"];
const PNPM_INSTALL_FILES = [...INSTALL_FILES, "pnpm-workspace.yaml"];
const PRISMA_INSTALL_FILES = [
  "prisma/schema.prisma",
  "schema.prisma",
  "prisma.config.ts",
  "prisma.config.js",
  "prisma.config.mts",
  "prisma.config.mjs",
  "prisma.config.cts",
  "prisma.config.cjs",
];

const NODE_LTS = [DEFAULT_NODE_MAJOR, 24, 26];

const VERSION = /^\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?$/;
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
/** `~12.3.4` and `12.3.x`: a later minor is refused, so the major alone is not enough. */
const MINOR_RANGE = /^~?\s*(\d+\.\d+)(?:\.[\dxX*]+)?$/;

/** The lockfile the package manager is read from, then the ones of other package managers. */
export function detectLockfiles(cwd: string, pkg: PackageJson): Lockfile[] {
  const found = existingLockfiles(cwd);
  const named = declaredPackageManager(pkg)?.manager;
  const chosen = found.find(({ manager }) => manager === named) ?? found[0];
  if (chosen === undefined) {
    return [];
  }
  return [chosen, ...found.filter(({ manager }) => manager !== chosen.manager)];
}

export function existingLockfiles(cwd: string): Lockfile[] {
  return LOCKFILES.filter(({ file }) => existsSync(join(cwd, file)));
}

export function detectPackageManager(cwd: string, pkg: PackageJson): PackageManager {
  return detectLockfiles(cwd, pkg)[0]?.manager ?? declaredPackageManager(pkg)?.manager ?? "unknown";
}

/** The optional `stack` fields. A field is left out when the image's default already fits. */
export function detectToolchain(
  cwd: string,
  pkg: PackageJson,
  git: string | null = "git",
): Pick<Stack, "packageManagerVersion" | "nodeVersion" | "installFiles"> {
  const manager = detectPackageManager(cwd, pkg);
  const { version: packageManagerVersion } = detectPackageManagerVersion(cwd, pkg, manager);
  const nodeVersion = detectNodeVersion(pkg);
  const files = manager === "pnpm" ? PNPM_INSTALL_FILES : [...INSTALL_FILES];
  if (manager === "npm") files.push("npm-shrinkwrap.json");
  const postinstall = pkg.scripts?.postinstall;
  const generatesPrisma =
    typeof postinstall === "string" && /\bprisma\s+generate\b/.test(postinstall);
  const installFiles = (generatesPrisma ? [...files, ...PRISMA_INSTALL_FILES] : files)
    .filter((file) => existsSync(join(cwd, file)) && !(git && isGitIgnored(cwd, file, git)))
    .sort();
  return {
    ...(packageManagerVersion === undefined ? {} : { packageManagerVersion }),
    ...(nodeVersion === undefined ? {} : { nodeVersion }),
    ...(installFiles.length === 0 ? {} : { installFiles }),
  };
}

/**
 * `init --update` keeps a version the user chose while the repository allows it: the lockfile only
 * suggests one, and `engines` is often a range (ADR-0010).
 */
export function acceptsPackageManagerVersion(
  cwd: string,
  pkg: PackageJson,
  manager: PackageManager,
  version: string,
): boolean {
  const declared = declaredPackageManager(pkg);
  if (declared?.manager === manager && declared.version !== undefined) {
    return declared.version === version;
  }
  const engine = engineRange(pkg, manager);
  if (engine !== undefined) {
    return acceptsRange(engine, version);
  }
  const candidates = manager === "pnpm" ? pnpmMajors(cwd) : [];
  // A newer pnpm may still read the lockfile; an older one cannot.
  return candidates.length === 0 || majorOf(version) >= Math.min(...candidates);
}

export function acceptsNodeVersion(pkg: PackageJson, version: string): boolean {
  const engine = engineRange(pkg, "node");
  return engine === undefined || acceptsRange(engine, version);
}

/** `packageManager`, then `engines`, then the lockfile. npm defaults to the version in Node.js. */
export function detectPackageManagerVersion(
  cwd: string,
  pkg: PackageJson,
  manager: PackageManager,
) {
  const fallback = { version: undefined, source: "image default" };
  if (manager === "unknown") {
    return fallback;
  }
  const declared = declaredPackageManager(pkg);
  if (declared?.manager === manager && declared.version !== undefined) {
    return { version: declared.version, source: "packageManager" };
  }
  const candidates = manager === "pnpm" ? pnpmMajors(cwd) : [];
  const engine = engineRange(pkg, manager);
  if (engine !== undefined) {
    const version = engineVersion(engine, manager, candidates);
    return version === undefined ? fallback : { version, source: `engines.${manager}` };
  }
  return candidates[0] === undefined
    ? fallback
    : { version: String(candidates[0]), source: "pnpm-lock.yaml" };
}

function engineVersion(engine: string, manager: PackageManager, candidates: readonly number[]) {
  if (EXACT_VERSION.test(engine)) {
    return engine;
  }
  const minor = MINOR_RANGE.exec(engine)?.[1];
  if (minor !== undefined) {
    return minor;
  }
  // Do not downgrade npm for a loose minimum (e.g. >=6). Node 22 ships npm 10.
  if (manager === "npm") {
    const spans = majorSpans(engine);
    if (spans.some(({ min, max }) => min <= 10 && max === Number.POSITIVE_INFINITY)) {
      return undefined;
    }
    const major = pickMajor(spans, [10]);
    return major === undefined ? undefined : String(major);
  }
  // Major 1 is what the image already uses for Yarn and Bun.
  const preferred = manager === "pnpm" ? candidates : [1];
  const major = pickMajor(majorSpans(engine), preferred);
  return major === undefined || (manager !== "pnpm" && major === 1) ? undefined : String(major);
}

/** Only when `engines.node` rules out the default and asks for a later one. */
function detectNodeVersion(pkg: PackageJson): string | undefined {
  const engine = engineRange(pkg, "node");
  if (engine === undefined) {
    return undefined;
  }
  const major = pickMajor(majorSpans(engine), NODE_LTS);
  return major === undefined || major <= DEFAULT_NODE_MAJOR ? undefined : String(major);
}

/**
 * pnpm majors that read `pnpm-lock.yaml`, preferred first. For 9.0 it is 10, as on Vercel: pnpm 11
 * and later stop on build scripts the project has not approved. pnpm 6 does not run on Node.js 22,
 * and pnpm 7 reads its lockfiles.
 */
function pnpmMajors(cwd: string): readonly number[] {
  const format = /^lockfileVersion:\s*['"]?(\d+)\.\d+/m.exec(
    read(join(cwd, "pnpm-lock.yaml")),
  )?.[1];
  switch (format) {
    case "5":
      return [7];
    case "6":
      return [8];
    case "7":
      return [9];
    case "9":
      return [10, 9, 11, 12];
    default:
      return [];
  }
}

export function declaredPackageManager(
  pkg: PackageJson,
): { manager: PackageManager; version: string | undefined } | undefined {
  if (typeof pkg.packageManager !== "string") {
    return undefined;
  }
  // Corepack may add a hash: pnpm@9.3.0+sha512.…
  const [name, version] = pkg.packageManager.split("+")[0]?.split("@") ?? [];
  const manager = PACKAGE_MANAGERS.find((candidate) => candidate === name);
  if (manager === undefined) {
    return undefined;
  }
  return {
    manager,
    version: version !== undefined && VERSION.test(version) ? version : undefined,
  };
}

function engineRange(pkg: PackageJson, name: string): string | undefined {
  if (typeof pkg.engines !== "object" || pkg.engines === null) {
    return undefined;
  }
  const range = (pkg.engines as Record<string, unknown>)[name];
  return typeof range === "string" && majorSpans(range).length > 0
    ? range.trim().replace(/^[=v]+/, "")
    : undefined;
}

function acceptsRange(range: string, version: string): boolean {
  if (EXACT_VERSION.test(range) && EXACT_VERSION.test(version)) {
    return range === version;
  }
  return allows(majorSpans(range), majorOf(version));
}

interface MajorSpan {
  min: number;
  max: number;
}

/**
 * The majors a semver range allows. Majors are enough: `node:24-alpine` and `pnpm@10` are the latest
 * of their major. Empty when the text is not a range, such as "please use pnpm".
 */
export function majorSpans(range: string): MajorSpan[] {
  return range.split("||").flatMap((part) => majorSpan(part.trim()) ?? []);
}

function majorSpan(part: string): MajorSpan | undefined {
  if (/^[*xX]?$/.test(part)) {
    return { min: 0, max: Number.POSITIVE_INFINITY };
  }
  const hyphen = /^v?(\d+)\S*\s+-\s+v?(\d+)\S*$/.exec(part);
  if (hyphen !== null) {
    return { min: Number(hyphen[1]), max: Number(hyphen[2]) };
  }
  const span = { min: 0, max: Number.POSITIVE_INFINITY };
  for (const comparator of part.replace(/([<>=~^])\s+/g, "$1").split(/\s+/)) {
    const match = /^(>=|<=|>|<|=|\^|~)?v?(\d+)((?:\.[\dxX*]+)*)(?:-[\w.-]+)?$/.exec(comparator);
    if (match === null) {
      return undefined;
    }
    const major = Number(match[2]);
    const rest = match[3] ?? "";
    switch (match[1]) {
      case ">=":
        span.min = Math.max(span.min, major);
        break;
      case ">":
        // `>22` starts at 23, `>22.1.0` still allows a later 22.
        span.min = Math.max(span.min, /\d/.test(rest) ? major : major + 1);
        break;
      case "<=":
        span.max = Math.min(span.max, major);
        break;
      case "<":
        // `<27` and `<27.0.0` stop at 26, `<27.5.0` allows an earlier 27.
        span.max = Math.min(span.max, /[1-9]/.test(rest) ? major : major - 1);
        break;
      default:
        span.min = Math.max(span.min, major);
        span.max = Math.min(span.max, major);
    }
  }
  return span.min <= span.max ? span : undefined;
}

/** The first preferred major the range allows, else the lowest one it names. */
function pickMajor(spans: readonly MajorSpan[], preferred: readonly number[]): number | undefined {
  const match = preferred.find((major) => allows(spans, major));
  if (match !== undefined) {
    return match;
  }
  const lowest = Math.min(...spans.map((span) => (span.min > 0 ? span.min : span.max)));
  return Number.isFinite(lowest) ? lowest : undefined;
}

function allows(spans: readonly MajorSpan[], major: number): boolean {
  return spans.some((span) => span.min <= major && major <= span.max);
}

function majorOf(version: string): number {
  return Number.parseInt(version, 10);
}

/** The host builds from a clone: an ignored file, such as an `.npmrc` with a token, is not in it. */
function isGitIgnored(cwd: string, file: string, git: string): boolean {
  try {
    execFileSync(
      git,
      ["--no-optional-locks", "-c", "core.fsmonitor=false", "check-ignore", "--quiet", "--", file],
      { cwd, stdio: "ignore", timeout: 5000 },
    );
    return true;
  } catch {
    // Exit 1: not ignored. Anything else: no git or no repository.
    return false;
  }
}

function read(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}
