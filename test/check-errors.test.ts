import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildProgram } from "../src/program.js";

async function run(...args: string[]) {
  let stdout = "";
  let stderr = "";
  const program = buildProgram({
    writeOut: (text) => {
      stdout += text;
    },
    writeErr: (text) => {
      stderr += text;
    },
  }).exitOverride();
  await program.parseAsync(args, { from: "user" });
  return { stdout, stderr, exitCode: process.exitCode };
}

interface ErrorEnvelope {
  command: string;
  status: string;
  errors: { code: string; message: string; path?: string }[];
}

function emptyDir(): string {
  return mkdtempSync(join(tmpdir(), "epsylon-check-errors-"));
}

afterEach(() => {
  process.exitCode = undefined;
});

describe("epsylon check errors", () => {
  it("reports a missing manifest on stderr and points to init", async () => {
    const result = await run("check", "--cwd", emptyDir());
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("epsylon.yaml was not found. Run epsylon init first.");
  });

  it("reports a missing manifest as MANIFEST_MISSING in JSON", async () => {
    const result = await run("check", "--cwd", emptyDir(), "--json");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    const envelope = JSON.parse(result.stdout) as ErrorEnvelope;
    expect(envelope).toMatchObject({ command: "check", status: "error" });
    expect(envelope.errors).toEqual([
      expect.objectContaining({ code: "MANIFEST_MISSING", message: expect.any(String) }),
    ]);
  });

  it("prints each manifest validation message on stderr", async () => {
    const cwd = emptyDir();
    writeFileSync(join(cwd, "epsylon.yaml"), "schemaVersion: 1\nproject: [\n", "utf8");
    const result = await run("check", "--cwd", cwd);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim().length).toBeGreaterThan(0);
  });

  it("returns manifest validation errors in the JSON envelope", async () => {
    const cwd = emptyDir();
    writeFileSync(join(cwd, "epsylon.yaml"), "schemaVersion: 1\n", "utf8");
    const result = await run("check", "--cwd", cwd, "--json");
    expect(result.exitCode).toBe(1);
    const envelope = JSON.parse(result.stdout) as ErrorEnvelope;
    expect(envelope).toMatchObject({ command: "check", status: "error" });
    expect(envelope.errors.length).toBeGreaterThan(0);
    expect(envelope.errors.every((error) => error.code === "MANIFEST_INVALID")).toBe(true);
  });

  it("reports an unreadable manifest as CHECK_FAILED", async () => {
    const cwd = emptyDir();
    // A directory named epsylon.yaml exists but cannot be read as a file.
    mkdirSync(join(cwd, "epsylon.yaml"));

    const json = await run("check", "--cwd", cwd, "--json");
    expect(json.exitCode).toBe(1);
    const envelope = JSON.parse(json.stdout) as ErrorEnvelope;
    expect(envelope.errors).toEqual([expect.objectContaining({ code: "CHECK_FAILED" })]);

    const human = await run("check", "--cwd", cwd);
    expect(human.exitCode).toBe(1);
    expect(human.stdout).toBe("");
    expect(human.stderr).toContain("EISDIR");
  });
});
