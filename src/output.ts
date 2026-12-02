import type { ProgramIO } from "./program.js";

/** Exit code used by commands that are not implemented yet. */
export const EXIT_NOT_IMPLEMENTED = 2;

/** Current `--json` envelope version; see docs/adr/0003-json-output-contract.md */
export const JSON_SCHEMA_VERSION = 1;

/** Reports that a command is not implemented yet and returns its exit code. */
export function notImplemented(command: string, json: boolean, io: ProgramIO): number {
  if (json) {
    io.writeOut(
      `${JSON.stringify({
        schemaVersion: JSON_SCHEMA_VERSION,
        command,
        status: "not_implemented",
        errors: [],
      })}\n`,
    );
  } else {
    io.writeErr(`epsylon ${command}: not implemented yet\n`);
  }
  return EXIT_NOT_IMPLEMENTED;
}
