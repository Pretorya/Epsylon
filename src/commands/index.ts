import type { Command } from "commander";
import type { ProgramIO } from "../io.js";
import { registerBuild } from "./build.js";
import { registerCheck } from "./check.js";
import { registerDeploy } from "./deploy.js";
import { registerDoctor } from "./doctor.js";
import { registerFix } from "./fix.js";
import { registerInit } from "./init.js";
import { registerPlan } from "./plan.js";
import { registerStatus } from "./status.js";

export { steps } from "./steps.js";

/** Keep command handlers out of `program.ts`. */
export function registerCommands(program: Command, io: ProgramIO): void {
  registerDoctor(program, io);
  registerFix(program, io);
  registerInit(program, io);
  registerPlan(program, io);
  registerCheck(program, io);
  registerBuild(program, io);
  registerDeploy(program, io);
  registerStatus(program, io);
}
