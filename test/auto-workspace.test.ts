import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { withAutoWorkspace } from "../src/local/auto-workspace.js";

const paths: string[] = [];
const signal = new AbortController().signal;
afterEach(() => {
  vi.unstubAllEnvs();
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "source-"));
  paths.push(root);
  writeFileSync(join(root, "entry"), "local");
  return root;
}

it("copies the current member, root and siblings with nested ignores and no Git or credentials", async () => {
  const root = fixture();
  const app = join(root, "apps", "web");
  mkdirSync(app, { recursive: true });
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "lib"));
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: ['apps/*']");
  writeFileSync(join(root, ".gitignore"), "*.tmp\nignored/\n");
  writeFileSync(join(app, ".gitignore"), "!keep.tmp\nlocal\n!.env\n");
  writeFileSync(join(app, "keep.tmp"), "pending");
  writeFileSync(join(root, "lib", "asset"), "untracked");
  chmodSync(join(root, "lib", "asset"), 0o751);
  symlinkSync("../../lib/asset", join(app, "link"));
  const excluded = [
    "local",
    "bad.tmp",
    ".env",
    ".env.dev",
    ".npmrc",
    "tls.key",
    "credentials.json",
    ".yarnrc.yml",
  ];
  for (const name of excluded) writeFileSync(join(app, name), "private");
  const dirs = ["ignored", ".epsylon", "node_modules", ".next", ".turbo", "dist", ".ssh", ".aws"];
  for (const name of dirs) mkdirSync(join(app, name));
  let context = "";
  const result = await withAutoWorkspace(app, signal, async (copy) => {
    context = dirname(dirname(copy));
    expect(relative(context, copy)).toBe(relative(root, app));
    expect(existsSync(join(context, ".git"))).toBe(false);
    expect(readFileSync(join(context, "entry"), "utf8")).toBe("local");
    for (const name of [...dirs, ...excluded]) expect(existsSync(join(copy, name))).toBe(false);
    expect(readFileSync(join(copy, "keep.tmp"), "utf8")).toBe("pending");
    expect(readlinkSync(join(copy, "link"))).toBe("../../lib/asset");
    expect(lstatSync(join(context, "lib", "asset")).mode & 0o777).toBe(0o751);
    writeFileSync(join(copy, "link"), "build edit");
    return true;
  });
  expect(result).toEqual({ integrity: "unchanged", cleanupFailures: [], value: true });
  expect(existsSync(context)).toBe(false);
  expect(readFileSync(join(root, "lib", "asset"), "utf8")).toBe("untracked");
});

it.each(["absolute", "escape", "ignored", "dangling", "cycle", "chain", "hard", "ignore file"])(
  "rejects unsafe links (%s)",
  async (kind) => {
    const root = fixture();
    const path = join(root, "link");
    const outside = fixture();
    writeFileSync(join(root, ".env"), "private");
    if (kind === "hard") linkSync(join(outside, "entry"), path);
    else if (kind === "ignore file") symlinkSync(join(outside, "entry"), join(root, ".gitignore"));
    else {
      symlinkSync(
        (
          {
            absolute: join(root, "entry"),
            escape: relative(root, outside),
            ignored: ".env",
            cycle: "link",
            chain: "second",
          } as Record<string, string>
        )[kind] ?? "missing",
        path,
      );
      if (kind === "chain") symlinkSync("entry", join(root, "second"));
    }
    const run = vi.fn();
    const result = await withAutoWorkspace(root, signal, run);
    expect(result.error?.code).toBe("WORKSPACE_UNSAFE");
    expect(result.cleanupFailures).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    expect(readFileSync(join(outside, "entry"), "utf8")).toBe("local");
  },
);

it.each(["bytes", "mode", "rename", "link", "directory", "delete"])(
  "detects concurrent changes to %s even on failure",
  async (kind) => {
    const root = fixture();
    const entry = join(root, "entry");
    symlinkSync("entry", join(root, "link"));
    writeFileSync(join(root, "second"), "local");
    let copy = "";
    const result = await withAutoWorkspace(root, signal, async (path) => {
      copy = path;
      if (kind === "bytes") writeFileSync(entry, "other");
      if (kind === "mode") chmodSync(entry, 0o700);
      if (kind === "rename") renameSync(join(root, "second"), join(root, "third"));
      if (kind === "directory") mkdirSync(join(root, "empty"));
      if (kind === "delete") unlinkSync(join(root, "second"));
      if (kind === "link") {
        unlinkSync(join(root, "link"));
        symlinkSync("second", join(root, "link"));
      }
      throw Error("private");
    });
    expect(result.integrity).toBe("changed");
    expect(result.error?.code).toBe("WORKSPACE_FAILED");
    expect(result.error?.message).not.toContain("private");
    expect(existsSync(copy)).toBe(false);
    expect(readFileSync(entry, "utf8")).toBe(kind === "bytes" ? "other" : "local");
  },
);

it("refuses a temp location inside the original", async () => {
  const root = fixture();
  vi.stubEnv("TMPDIR", root);
  const result = await withAutoWorkspace(root, signal, vi.fn());
  expect(result.error?.code).toBe("WORKSPACE_UNSAFE");
});

it("reports a replaced temporary directory and never follows it for cleanup", async () => {
  const root = fixture();
  const other = fixture();
  let leftover = "";
  const result = await withAutoWorkspace(root, signal, async (copy) => {
    const temp = dirname(copy);
    leftover = basename(temp);
    renameSync(temp, join(root, ".cache"));
    symlinkSync(other, temp);
    paths.unshift(temp);
  });
  expect(result.cleanupFailures).toEqual([leftover]);
  expect(readFileSync(join(other, "entry"), "utf8")).toBe("local");
});

it("preserves read-only paths and can still clean them up", async () => {
  const root = fixture();
  const dir = join(root, "assets");
  mkdirSync(dir);
  writeFileSync(join(dir, "logo"), "icon");
  chmodSync(dir, 0o555);
  try {
    const result = await withAutoWorkspace(
      root,
      signal,
      async (copy) => lstatSync(join(copy, "assets")).mode & 0o777,
    );
    expect(result).toEqual({ value: 0o555, integrity: "unchanged", cleanupFailures: [] });
  } finally {
    chmodSync(dir, 0o755);
  }
});

it("never silently drops Docker exclusions", async () => {
  const root = fixture();
  writeFileSync(join(root, ".dockerignore"), "local");
  writeFileSync(join(root, ".gitignore"), ".dockerignore");
  expect((await withAutoWorkspace(root, signal, vi.fn())).error?.code).toBe("WORKSPACE_UNSAFE");
});
