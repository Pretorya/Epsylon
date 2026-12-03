/** Human-readable text for commands that are still stubs. */
export function writeNotImplemented(
  command: string,
  io: { writeErr: (text: string) => void },
): void {
  io.writeErr(`epsylon ${command}: not implemented yet\n`);
}
