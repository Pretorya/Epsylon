import type { Command } from "commander";
import type { ProgramIO } from "../io.js";
import { stepByName } from "./steps.js";
import { registerStub } from "./stub.js";

export function registerDeploy(program: Command, io: ProgramIO): void {
  registerStub(program, io, stepByName("deploy"));
}
