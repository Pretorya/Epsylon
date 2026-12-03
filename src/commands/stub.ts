import type { Command } from "commander";
import type { ProgramIO } from "../io.js";
import { writeNotImplemented } from "../output/human.js";
import { EXIT_NOT_IMPLEMENTED, writeJsonEnvelope } from "../output/json.js";

export interface CommandStep {
  name: string;
  description: string;
}

/** Reports that a command is not implemented yet and returns its exit code. */
export function notImplemented(command: string, json: boolean, io: ProgramIO): number {
  if (json) {
    writeJsonEnvelope(io, {
      command,
      status: "not_implemented",
      errors: [],
    });
  } else {
    writeNotImplemented(command, io);
  }
  return EXIT_NOT_IMPLEMENTED;
}

/**
 * Registers a stub command. Real handlers replace this registration in place.
 * `--json` is on every command (ADR-0003).
 */
export function registerStub(
  program: Command,
  io: ProgramIO,
  step: CommandStep,
  configure?: (command: Command) => void,
): void {
  const command = program
    .command(step.name)
    .description(step.description)
    .option("--json", "print machine-readable JSON output");

  configure?.(command);

  command.action((options: { json?: boolean }) => {
    process.exitCode = notImplemented(step.name, options.json === true, io);
  });
}
