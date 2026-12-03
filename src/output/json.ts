/**
 * Single serializer for the ADR-0003 `--json` envelope.
 * Stdout is one JSON object per invocation, one line, for CI.
 */

/** Envelope version. This is not the manifest schema version. */
export const JSON_SCHEMA_VERSION = 1;

/** Completed command. */
export const EXIT_SUCCESS = 0;

/** Failed command, or a partial result that is still usable. */
export const EXIT_ERROR = 1;

/** Command stub. Matches the historical skeleton exit code. */
export const EXIT_NOT_IMPLEMENTED = 2;

export type CommandStatus = "success" | "error" | "partial" | "not_implemented";

export interface JsonError {
  code: string;
  message: string;
  path?: string;
}

export type JsonObject = { [key: string]: JsonValue };
export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;

/** Fields the caller supplies. `schemaVersion` is stamped by the serializer. */
export interface JsonEnvelope {
  command: string;
  status: CommandStatus;
  data?: JsonObject;
  errors?: readonly JsonError[];
}

interface SerializedEnvelope {
  schemaVersion: number;
  command: string;
  status: CommandStatus;
  data?: JsonObject;
  errors?: JsonError[];
}

const exitCodeByStatus = {
  success: EXIT_SUCCESS,
  error: EXIT_ERROR,
  partial: EXIT_ERROR,
  not_implemented: EXIT_NOT_IMPLEMENTED,
} as const satisfies Record<CommandStatus, number>;

/**
 * Default process exit code for a status.
 * A command may still return another non-zero code for a domain-specific failure.
 */
export function exitCodeForStatus(status: CommandStatus): number {
  return exitCodeByStatus[status];
}

/** One JSON line plus a trailing newline. Unknown fields are dropped. */
export function serializeJsonEnvelope(envelope: JsonEnvelope): string {
  const payload: SerializedEnvelope = {
    schemaVersion: JSON_SCHEMA_VERSION,
    command: envelope.command,
    status: envelope.status,
  };

  if (envelope.data !== undefined) {
    payload.data = envelope.data;
  }

  if (envelope.errors !== undefined) {
    payload.errors = envelope.errors.map((error) => {
      const item: JsonError = { code: error.code, message: error.message };
      if (error.path !== undefined) {
        item.path = error.path;
      }
      return item;
    });
  }

  return `${JSON.stringify(payload)}\n`;
}

export function writeJsonEnvelope(
  io: { writeOut: (text: string) => void },
  envelope: JsonEnvelope,
): void {
  io.writeOut(serializeJsonEnvelope(envelope));
}
