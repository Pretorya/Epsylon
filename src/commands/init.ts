import type { Command } from "commander";
import type { ProgramIO } from "../io.js";
import { stepByName } from "./steps.js";
import { registerStub } from "./stub.js";

export function registerInit(program: Command, io: ProgramIO): void {
  registerStub(program, io, stepByName("init"), (command) => {
    command
      .option("--force", "overwrite an existing epsylon.yaml")
      .option("--cwd <path>", "analyse another directory", process.cwd());
  });
}
