import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runFix } from "../src/commands/fix.js";
import { runLockfileFix } from "../src/commands/lockfile-fix.js";
import type { NpmRunner } from "../src/local/npm-repair.js";

const version = "11.21.3";
const manifest = { packageManager: "npm@11.21.3", dependencies: { next: "16.5.0" } };
function lock(next: string) {
  return JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": { dependencies: { next } },
      "node_modules/next": { version: next },
      "node_modules/next/node_modules/foo": { version: next, optional: true },
    },
  });
}
const old = lock("16.4.6"),
  candidate = lock("16.5.0");
let cwd: string;
const path = (name = "package-lock.json") => join(cwd, name);
const prepare = { resolve: true, allowNetwork: true };
const npm = vi.fn<NpmRunner>();
function invoke(options: Parameters<typeof runLockfileFix>[1] = {}) {
  let out = "";
  const code = runLockfileFix(
    cwd,
    { json: true, ...options },
    {
      writeOut: (s) => {
        out += s;
      },
      writeErr: () => {
        throw Error();
      },
    },
    npm,
  );
  expect(out).not.toContain("private-value");
  const result = JSON.parse(out);
  expect(code).toBe(result.status === "success" ? 0 : 1);
  return result;
}
function approve() {
  const { previewId: apply } = invoke(prepare).data;
  expect(apply).toMatch(/^[a-f0-9]{64}$/);
  return { apply, allowNetwork: true };
}
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "epsylon-lock-"));
  writeFileSync(path("package.json"), JSON.stringify(manifest));
  writeFileSync(path(), old);
  npm.mockReset().mockReturnValue({ lock: candidate, version });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(cwd, { force: true, recursive: true });
});
describe("reviewed lockfile repair", () => {
  it("requires explicit resolution and network approval and repeats a clean install before replacing only the lock", () => {
    expect(invoke().data.reason).toContain("eligible for reviewed repair");
    expect(invoke().data.next).toContain("--resolve --allow-network");
    expect(invoke({ resolve: true }).errors[0].code).toBe("FIX_NETWORK_REQUIRED");
    expect(npm).not.toHaveBeenCalled();
    const { previewId, diff, npmVersion } = invoke(prepare).data;
    expect(npmVersion).toBe(version);
    expect(diff).toContain("node_modules/next/node_modules/foo");
    expect(diff).toContain('"optional":true');
    expect(invoke({ apply: previewId }).errors[0].code).toBe("FIX_NETWORK_REQUIRED");
    expect(readFileSync(path(), "utf8")).toBe(old);
    expect(invoke({ apply: previewId, allowNetwork: true }).data).toMatchObject({
      action: "applied",
      verified: true,
      toolchain: { metadata: { status: "matching" } },
    });
    expect(invoke(prepare).data.action).toBe("unchanged");
    expect(npm.mock.calls.map(([{ lock, npm }, stage]) => [stage, lock, npm])).toEqual([
      ["resolve", old, version],
      ["resolve", old, version],
      ["verify", candidate, version],
    ]);
    expect(readFileSync(path(), "utf8")).toBe(candidate);
    expect(readFileSync(path("package.json"), "utf8")).toBe(JSON.stringify(manifest));
    expect(readdirSync(cwd).sort()).toEqual(["package-lock.json", "package.json"]);
  });
  it("leaves a compatible range alone", () => {
    writeFileSync(path("package.json"), JSON.stringify({ dependencies: { next: "^16.4.0" } }));
    expect(invoke(prepare).data.action).toBe("unchanged");
    expect(npm).not.toHaveBeenCalled();
  });
  it.each([
    "bun.lock",
    "yarn.lock",
    "npm-shrinkwrap.json",
    "pnpm-workspace.yaml",
    ".npmrc",
    "workspaces",
    "pnpm",
  ])("refuses ambiguous or unsupported %s", (name) => {
    if (name === "workspaces")
      writeFileSync(path("package.json"), JSON.stringify({ ...manifest, workspaces: ["apps/*"] }));
    else if (name === "pnpm") {
      rmSync(path());
      writeFileSync(
        path("package.json"),
        JSON.stringify({ ...manifest, packageManager: "pnpm@10.33.0" }),
      );
      writeFileSync(path("pnpm-lock.yaml"), "lockfileVersion: '9.0'");
    } else writeFileSync(path(name), "{}");
    expect(invoke(prepare).data.action).toBe("manual");
    expect(npm).not.toHaveBeenCalled();
  });
  it("does not resolve a linked lockfile", () => {
    writeFileSync(path("original"), old);
    rmSync(path());
    symlinkSync(path("original"), path());
    expect(invoke(prepare).status).toBe("error");
    expect(npm).not.toHaveBeenCalled();
  });
  it.each(["manifest", "lock", "image", "candidate", "concurrent edit"])(
    "rejects stale approvals after a change to %s",
    (what) => {
      const options = approve();
      if (what === "manifest")
        writeFileSync(path("package.json"), JSON.stringify({ ...manifest, name: "changed" }));
      if (what === "lock") writeFileSync(path(), `${old}\n`);
      if (what === "image") vi.stubEnv("EPSYLON_NPM_IMAGE", "node:22");
      if (what === "candidate") npm.mockReturnValue({ version, lock: `${candidate}\n` });
      if (what === "concurrent edit")
        npm.mockImplementation((_, stage) => {
          if (stage === "verify") writeFileSync(path(), "external edit");
          return { version, lock: candidate };
        });
      expect(invoke(options).errors[0].code).toBe("FIX_PREVIEW_MISMATCH");
      expect(readFileSync(path(), "utf8")).toBe(
        what === "concurrent edit" ? "external edit" : what === "lock" ? `${old}\n` : old,
      );
    },
  );
  it.each(["resolve", "verify", "tampered", "pin", "private", "stale"])(
    "rejects %s failures without exposing resolver output or changing files",
    (failure) => {
      const options = approve();
      npm.mockImplementation((_, stage) => {
        if (stage === failure) throw Error("private-value");
        if (failure === "pin") return { version: "10.0.1", lock: candidate };
        if (failure === "stale") return { version, lock: old };
        if (failure === "private")
          return {
            version,
            lock: candidate.replace(
              '"optional":true',
              '"resolved":"https://private-value@registry.npmjs.org/foo"',
            ),
          };
        return { version, lock: stage === "verify" ? old : candidate };
      });
      expect(invoke(options).errors[0].code).toBe(
        failure === "pin"
          ? "FIX_NPM_IMAGE"
          : failure === "verify" || failure === "tampered"
            ? "FIX_INSTALL_FAILED"
            : "FIX_RESOLUTION_FAILED",
      );
      expect(readFileSync(path(), "utf8")).toBe(old);
    },
  );
  it("never sends registry credentials to the resolver", () => {
    writeFileSync(
      path(),
      old.replace(
        '"optional":true',
        '"resolved":"https://registry.npmjs.org/foo?token=private-value"',
      ),
    );
    expect(invoke(prepare).data.action).toBe("manual");
    expect(npm).not.toHaveBeenCalled();
  });
  it("rejects unrelated network flags and mixed modes", () => {
    for (const options of [
      { resolve: true },
      { allowNetwork: true },
      { lockfile: true, migrations: true },
      { lockfile: true, apply: "id", resolve: true },
    ])
      expect(runFix({ cwd, ...options }, { writeOut: () => {}, writeErr: () => {} })).toBe(1);
  });
});
