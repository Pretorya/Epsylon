import { afterEach, describe, expect, it } from "vitest";
import { EXIT_NOT_IMPLEMENTED } from "../src/output/index.js";
import { buildProgram, steps } from "../src/program.js";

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
  it("exposes the four MVP commands in order", () => {
    const names = buildProgram().commands.map((command) => command.name());
    expect(names).toEqual(["init", "plan", "check", "deploy"]);
  });

  it("prints its version", async () => {
    await expect(run("--version")).rejects.toMatchObject({ code: "commander.version" });
  });

  it("keeps the stub flags", () => {
    const flags = (name: string) => {
      const command = buildProgram().commands.find((candidate) => candidate.name() === name);
      return command?.options.map((option) => option.long);
    };

    expect(flags("init")).toEqual(["--json", "--force", "--cwd"]);
    expect(flags("plan")).toEqual(["--json", "--cwd"]);
    expect(flags("check")).toEqual(["--json", "--strict"]);
    expect(flags("deploy")).toEqual(["--json"]);
  });

  it.each(steps.map((step) => step.name).filter((name) => name !== "init" && name !== "plan"))(
    "%s reports it is not implemented",
    async (name) => {
      const { stdout, stderr, exitCode } = await run(name);
      expect(stdout).toBe("");
      expect(stderr).toBe(`epsylon ${name}: not implemented yet\n`);
      expect(exitCode).toBe(EXIT_NOT_IMPLEMENTED);
    },
  );

  it.each(steps.map((step) => step.name).filter((name) => name !== "init" && name !== "plan"))(
    "%s --json prints the envelope only",
    async (name) => {
      const { stdout, stderr, exitCode } = await run(name, "--json");
      expect(stderr).toBe("");
      expect(JSON.parse(stdout)).toEqual({
        schemaVersion: 1,
        command: name,
        status: "not_implemented",
        errors: [],
      });
      expect(exitCode).toBe(EXIT_NOT_IMPLEMENTED);
    },
  );
});
