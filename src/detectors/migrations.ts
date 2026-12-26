import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function packageScripts(cwd: string): Map<string, string> {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
    return new Map(
      Object.entries(pkg.scripts ?? {}).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return new Map();
  }
}

const prismaDeploy = /\bprisma\s+migrate\s+deploy\b/;
const drizzleMigrate = /\bdrizzle-kit\s+migrate\b/;

/** Installing an ORM, generating the client or pushing a schema is not a migration history. */
export function migrationTools(cwd: string): ("prisma" | "drizzle")[] {
  const commands = [...packageScripts(cwd).values()];
  const tools: ("prisma" | "drizzle")[] = [];
  if (
    commands.some((command) => prismaDeploy.test(command)) ||
    ["prisma/migrations", "migrations"].some((dir) => {
      const folder = join(cwd, dir);
      return (
        existsSync(join(cwd, dir, "..", "schema.prisma")) &&
        existsSync(folder) &&
        readdirSync(folder, { withFileTypes: true }).some(
          (entry) => entry.isDirectory() && existsSync(join(folder, entry.name, "migration.sql")),
        )
      );
    })
  )
    tools.push("prisma");
  const folder = join(cwd, "drizzle");
  if (
    commands.some((command) => drizzleMigrate.test(command)) ||
    (existsSync(folder) &&
      readdirSync(folder).some(
        (file) => file.endsWith(".sql") || existsSync(join(folder, file, "migration.sql")),
      ))
  )
    tools.push("drizzle");
  return tools;
}

/** Never rewrite shell syntax or print a script (it can contain credentials). */
export function unsafeBuildScript(cwd: string): string | undefined {
  const commands = packageScripts(cwd);
  const seen = new Set<string>();
  function unsafe(name: string): boolean {
    const command = commands.get(name);
    if (!command || seen.has(name)) return false;
    seen.add(name);
    if (
      /\b(?:prisma\s+(?:migrate\s+(?:deploy|dev|reset)|db\s+push)|drizzle-kit\s+(?:migrate|push))\b/.test(
        command,
      )
    )
      return true;
    for (const [, script] of command.matchAll(/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)/g)) {
      if (script && unsafe(script)) return true;
    }
    return false;
  }
  return ["preinstall", "install", "postinstall", "prepare", "prebuild", "build", "postbuild"].find(
    unsafe,
  );
}

export function buildScriptWarning(cwd: string): string | undefined {
  const script = unsafeBuildScript(cwd);
  if (script)
    return (
      "package.json scripts." +
      script +
      " runs a database change. Remove it from the install/build chain and configure database.migrations in epsylon.yaml. Keep client generation and next build."
    );
}
