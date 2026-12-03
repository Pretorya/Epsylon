import type { Command } from "commander";
import type { ProgramIO } from "../io.js";
import { stepByName } from "./steps.js";
import { registerStub } from "./stub.js";

export function registerCheck(program: Command, io: ProgramIO): void {
  registerStub(program, io, stepByName("check"), (command) => {
    command.option("--strict", "treat unverifiable error-severity rules as failures (for CI)");
  });
}
