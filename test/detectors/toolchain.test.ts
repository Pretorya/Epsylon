import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  acceptsNodeVersion,
  acceptsPackageManagerVersion,
  detectLockfiles,
  detectPackageManager,
  detectToolchain,
  majorSpans,
  type PackageJson,
} from "../../src/detectors/toolchain.js";

const PNPM_9 = { "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" };

function repo(files: Record<string, string> = {}): string {
  const cwd = mkdtempSync(join(tmpdir(), "epsylon-toolchain-"));
  for (const [name, contents] of Object.entries(files)) {
    mkdirSync(join(cwd, name, ".."), { recursive: true });
    writeFileSync(join(cwd, name), contents, "utf8");
  }
  return cwd;
}

function version(files: Record<string, string>, pkg: PackageJson = {}): string | undefined {
  return detectToolchain(repo(files), pkg).packageManagerVersion;
}

describe("package manager version (#193)", () => {
  it("reads packageManager first, without its hash", () => {
    expect(
      version(PNPM_9, { packageManager: "pnpm@9.3.0+sha512.ee7b93e0", engines: { pnpm: ">=10" } }),
    ).toBe("9.3.0");
    expect(version({ "yarn.lock": "" }, { packageManager: "yarn@4.12.0" })).toBe("4.12.0");
    expect(version({ "bun.lock": "" }, { packageManager: "bun@1.3.5" })).toBe("1.3.5");
  });

  it("ignores packageManager when it names another tool or no version", () => {
    expect(version(PNPM_9, { packageManager: "yarn@4.12.0" })).toBe("10");
    expect(version(PNPM_9, { packageManager: "pnpm" })).toBe("10");
    expect(version(PNPM_9, { packageManager: "pnpm@latest" })).toBe("10");
  });

  it.each([
    ["12.3.4", "12.3.4"],
    // pnpm refuses to run outside engines.pnpm, so the minor is kept when the range fixes it.
    ["~12.3.4", "12.3"],
    ["12.3.x", "12.3"],
    ["^12.3.4", "12"],
    [">=9", "10"],
    [">=9 <10", "9"],
    [">=11", "11"],
    [">=13.1.0", "13"],
    ["8.x || 9.x", "9"],
    ["please use pnpm", "10"],
  ])("engines.pnpm %s gives %s", (range, expected) => {
    expect(version(PNPM_9, { engines: { pnpm: range } })).toBe(expected);
  });

  it.each([
    ["5.3", "7"],
    ["5.4", "7"],
    ["'6.0'", "8"],
    ["'7.0'", "9"],
    ["'9.0'", "10"],
  ])("lockfileVersion %s gives pnpm %s", (format, expected) => {
    expect(version({ "pnpm-lock.yaml": `---\nlockfileVersion: ${format}\n` })).toBe(expected);
  });

  it("honours npm pins and keeps the bundled npm for a loose minimum", () => {
    const files = { "package-lock.json": "{}" };
    expect(version(files, { packageManager: "npm@11.0.0", engines: { npm: "10" } })).toBe("11.0.0");
    expect(version(files, { engines: { npm: "^11.0.0" } })).toBe("11");
    expect(version(files, { engines: { npm: ">=6" } })).toBeUndefined();
    expect(version(files)).toBeUndefined();
  });

  it("leaves it out when nothing says it", () => {
    expect(version({ "pnpm-lock.yaml": "not a lockfile\n" })).toBeUndefined();
    expect(version({ "bun.lock": '{ "lockfileVersion": 2 }' })).toBeUndefined();
    expect(version({ "bun.lock": "" }, { engines: { bun: ">=1.2" } })).toBeUndefined();
    expect(version({ "yarn.lock": "" }, { engines: { yarn: ">=1.22" } })).toBeUndefined();
    expect(version({ "yarn.lock": "" }, { engines: { yarn: "^4.0.0" } })).toBe("4");
    expect(version({}, {})).toBeUndefined();
  });
});

describe("Node.js version (#193)", () => {
  it.each([
    [">=24", "24"],
    ["24.x", "24"],
    ["24", "24"],
    [">=23", "24"],
    [">=26.0.0 <27", "26"],
    [">22", "24"],
    ["^20.19.0 || >=22.12.0", undefined],
    [">=18.17.0", undefined],
    [">22.1.0", undefined],
    ["20.x", undefined],
    ["<=20", undefined],
    ["*", undefined],
    ["lts/*", undefined],
  ])("engines.node %s gives %s", (range, expected) => {
    expect(detectToolchain(repo(), { engines: { node: range } }).nodeVersion).toBe(expected);
  });

  it("reads the forms of a semver range", () => {
    expect(majorSpans("20 - 24")).toEqual([{ min: 20, max: 24 }]);
    expect(majorSpans(">= 20 < 24")).toEqual([{ min: 20, max: 23 }]);
    expect(majorSpans("<24.5.0")).toEqual([{ min: 0, max: 24 }]);
    expect(majorSpans(">=24 <22")).toEqual([]);
    expect(majorSpans("")).toEqual([{ min: 0, max: Number.POSITIVE_INFINITY }]);
  });
});

describe("lockfiles (#193)", () => {
  const both = { "package-lock.json": "{}", "bun.lock": "" };

  it("puts the one it uses first", () => {
    expect(detectLockfiles(repo(both), {}).map(({ file }) => file)).toEqual([
      "package-lock.json",
      "bun.lock",
    ]);
    expect(detectLockfiles(repo(), {})).toEqual([]);
  });

  it("lets packageManager choose between two", () => {
    const pkg = { packageManager: "bun@1.3.5" };
    expect(detectLockfiles(repo(both), pkg)[0]?.file).toBe("bun.lock");
    expect(detectPackageManager(repo(both), pkg)).toBe("bun");
  });

  it("does not report two files of the same package manager", () => {
    const files = { "package-lock.json": "{}", "npm-shrinkwrap.json": "{}" };
    expect(detectLockfiles(repo(files), {})).toHaveLength(1);
  });
});

describe("files the install needs (#193)", () => {
  const files = {
    ".npmrc": "",
    "patches/next.patch": "",
    "pnpm-workspace.yaml": "",
  };

  it("lists the ones that exist, and the pnpm workspace only for pnpm", () => {
    expect(detectToolchain(repo({ ...PNPM_9, ...files }), {}).installFiles).toEqual([
      ".npmrc",
      "patches",
      "pnpm-workspace.yaml",
    ]);
    expect(detectToolchain(repo({ "yarn.lock": "", ...files }), {}).installFiles).toEqual([
      ".npmrc",
      "patches",
    ]);
    expect(detectToolchain(repo(PNPM_9), {})).not.toHaveProperty("installFiles");
  });

  it("leaves out a file git ignores: the host's clone does not have it", () => {
    const cwd = repo({ ...PNPM_9, ...files, ".gitignore": ".npmrc\n" });
    execFileSync("git", ["init", "--quiet"], { cwd });
    expect(detectToolchain(cwd, {}).installFiles).toEqual(["patches", "pnpm-workspace.yaml"]);
  });

  it("includes the Prisma schema and config only for a generate postinstall (#184)", () => {
    const cwd = repo({ "schema.prisma": "", "prisma.config.ts": "" });
    expect(detectToolchain(cwd, {})).toEqual({});
    expect(detectToolchain(cwd, { scripts: { postinstall: "echo installed" } })).toEqual({});
    const scripts = { postinstall: "npx prisma generate && node check.js" };
    expect(detectToolchain(cwd, { scripts }).installFiles).toEqual([
      "prisma.config.ts",
      "schema.prisma",
    ]);
  });
});

describe("a version already in the manifest (ADR-0010)", () => {
  const accepts = (pkg: PackageJson, value: string, files: Record<string, string> = PNPM_9) =>
    acceptsPackageManagerVersion(repo(files), pkg, "pnpm", value);

  it("must equal packageManager", () => {
    expect(accepts({ packageManager: "pnpm@10.33.0" }, "10.33.0")).toBe(true);
    expect(accepts({ packageManager: "pnpm@10.33.0" }, "9.15.0")).toBe(false);
  });

  it("must be in the engines range", () => {
    expect(accepts({ engines: { pnpm: ">=9" } }, "12")).toBe(true);
    expect(accepts({ engines: { pnpm: ">=9" } }, "8.15.9")).toBe(false);
    expect(accepts({ engines: { pnpm: "12.3.4" } }, "12.3.5")).toBe(false);
    expect(acceptsNodeVersion({ engines: { node: ">=24" } }, "26")).toBe(true);
    expect(acceptsNodeVersion({ engines: { node: ">=24" } }, "22")).toBe(false);
    expect(acceptsNodeVersion({}, "26")).toBe(true);
  });

  it("must be able to read the lockfile", () => {
    expect(accepts({}, "9")).toBe(true);
    expect(accepts({}, "13")).toBe(true);
    expect(accepts({}, "8")).toBe(false);
    expect(accepts({}, "8", {})).toBe(true);
  });
});
