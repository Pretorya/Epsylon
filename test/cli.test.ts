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

afterEach(() => {
  process.exitCode = undefined;
});

describe("epsylon", () => {
  it("exposes the commands in migration order", () => {
    const names = buildProgram().commands.map((command) => command.name());
    expect(names).toEqual(["doctor", "fix", "init", "plan", "check", "build", "deploy", "status"]);
  });

  it("prints its version", async () => {
    await expect(run("--version")).rejects.toMatchObject({ code: "commander.version" });
  });

  it("keeps the stub flags", () => {
    const flags = (name: string) => {
      const command = buildProgram().commands.find((candidate) => candidate.name() === name);
      return command?.options.map((option) => option.long);
    };

    expect(flags("doctor")).toEqual([
      "--json",
      "--cwd",
      "--env-file",
      "--build-log",
      "--build-result",
    ]);
    expect(flags("fix")).toEqual([
      "--migrations",
      "--build-inputs",
      "--build-input",
      "--lockfile",
      "--resolve",
      "--allow-network",
      "--json",
      "--cwd",
      "--apply",
    ]);
    expect(flags("init")).toEqual([
      "--json",
      "--force",
      "--update",
      "--dry-run",
      "--fix-next",
      "--apply",
      "--target",
      "--cwd",
    ]);
    expect(flags("plan")).toEqual(["--json", "--cwd"]);
    expect(flags("check")).toEqual(["--json", "--strict", "--cwd", "--report"]);
    expect(flags("build")).toEqual([
      "--json",
      "--cwd",
      "--env-file",
      "--artifact-proxy",
      "--auto",
      "--smoke",
      "--probe-path",
      "--expect-status",
      "--timeout",
    ]);
    expect(flags("deploy")).toEqual([
      "--json",
      "--cwd",
      "--dry-run",
      "--wait",
      "--probe",
      "--probe-path",
      "--expect-status",
      "--take-over-domain",
      "--env-file",
      "--create-database",
      "--timeout",
    ]);
    expect(flags("status")).toEqual([
      "--json",
      "--cwd",
      "--probe",
      "--probe-path",
      "--expect-status",
      "--drift",
      "--strict",
    ]);
  });
});
