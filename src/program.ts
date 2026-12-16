import { Command } from "commander";
import { registerCommands } from "./commands/index.js";
import { type ProgramIO, processIO } from "./io.js";
import { EPSYLON_VERSION } from "./version.js";

export { steps } from "./commands/index.js";
export type { ProgramIO } from "./io.js";

export function buildProgram(io: ProgramIO = processIO): Command {
  const program = new Command()
    .name("epsylon")
    .description(
      "Migrate a Vercel-hosted Next.js app to sovereign European infrastructure with Coolify or Dokploy.",
    )
    .version(EPSYLON_VERSION)
    .configureOutput({ writeOut: io.writeOut, writeErr: io.writeErr });

  registerCommands(program, io);
  return program;
}
