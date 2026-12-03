import { createRequire } from "node:module";
import { Command } from "commander";
import { registerCommands } from "./commands/index.js";
import { type ProgramIO, processIO } from "./io.js";

const require = createRequire(import.meta.url);
const { version } = require("../package.json") as { version: string };

export { steps } from "./commands/index.js";
export type { ProgramIO } from "./io.js";

export function buildProgram(io: ProgramIO = processIO): Command {
  const program = new Command()
    .name("epsylon")
    .description(
      "Migrate a Vercel-hosted Next.js app to sovereign European infrastructure with Coolify.",
    )
    .version(version)
    .configureOutput({ writeOut: io.writeOut, writeErr: io.writeErr });

  registerCommands(program, io);
  return program;
}
