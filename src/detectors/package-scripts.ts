import { readFileSync } from "node:fs";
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

export const INSTALL = ["preinstall", "install", "postinstall", "prepare"];
export const BUILD = ["prebuild", "build", "postbuild"];

/** Follow local package script names, never treating a shell argument as a path to execute. */
export function* scriptChain(cwd: string, hooks: string[], commands = packageScripts(cwd)) {
  const seen = new Set(hooks);
  const queue = hooks.map((name) => [name]);
  for (const chain of queue) {
    const name = chain.at(-1);
    if (!name) continue;
    const command = commands.get(name);
    if (command === undefined) continue;
    const references = scriptReferences(command);
    let truncated = false;
    for (const ref of references) {
      if (!commands.has(ref) || seen.has(ref)) continue;
      if (chain.length >= 32 || queue.length >= 256) {
        truncated = true;
        break;
      }
      seen.add(ref);
      queue.push([...chain, ref]);
    }
    yield { name, command, chain, references, truncated };
  }
}

export function scriptReferences(command: string) {
  const refs = new Set<string>();
  for (const step of command.split(/&&|[;|&\n]/)) {
    for (const [, script] of step.matchAll(
      /\b(?:npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+)?(?:--[\w-]+\s+)*([\w:.-]+)/g,
    )) {
      if (script) refs.add(script);
    }
    const all = step.match(/\b(?:npm-run-all|run-s|run-p)\s+(.+)/);
    if (all?.[1])
      for (const arg of all[1].split(/\s+/)) {
        if (/^[\w:.-]+$/.test(arg)) refs.add(arg);
      }
  }
  return refs;
}
