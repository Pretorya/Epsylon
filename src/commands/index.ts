import type { Command } from "commander";
import type { ProgramIO } from "../io.js";
import { registerCheck } from "./check.js";
import { registerDeploy } from "./deploy.js";
import { registerInit } from "./init.js";
import { registerPlan } from "./plan.js";
import { registerStatus } from "./status.js";

export { steps } from "./steps.js";

/** Attaches init, plan, check, deploy, and status. Handlers stay out of `program.ts`. */
export function registerCommands(program: Command, io: ProgramIO): void {
  registerInit(program, io);
  registerPlan(program, io);
  registerCheck(program, io);
  registerDeploy(program, io);
  registerStatus(program, io);
}
