import { parseExpression } from "@babel/parser";
import type { Node } from "@babel/types";
import { packageScripts } from "./package-scripts.js";

type Tool = "prisma" | "drizzle";
type Step = { command: string; path: string[] };
const moves = {
  prisma: "prisma migrate deploy",
  drizzle: "drizzle-kit migrate",
};

// Only serial, argument-free references. A delegated script is left intact,
// so removing its invocation must remove exactly one operation.
export function splitHook(cwd: string, hook: "postinstall" | "build", customClient: boolean) {
  const scripts = packageScripts(cwd);
  let budget = 128;
  function trace(command: string, path: string[]): Step[] | undefined {
    if (--budget < 0 || path.length > 12) return;
    if (
      /^(?:prisma (?:migrate deploy|generate)|(?:dotenv -c -- )?drizzle-kit migrate|next build(?: --turbo)?|tsc --noEmit|eslint \.)$/.test(
        command,
      )
    )
      return [{ command, path }];
    const name = /^(?:(?:npm|pnpm|yarn|bun) run |(?:pnpm|yarn) (?=[\w.-]+:))(\w[\w:.-]*)$/.exec(
      command,
    )?.[1];
    if (name) {
      const nested = scripts.get(name);
      if (!nested || path.includes(name) || scripts.has(`pre${name}`) || scripts.has(`post${name}`))
        return;
      return trace(nested, [...path, name]);
    }
    const parts = chain(command);
    if (parts.steps.length < 2) return;
    const steps: Step[] = [];
    for (const part of parts.steps) {
      const found = trace(part, path);
      if (!found) return;
      steps.push(...found);
    }
    return steps;
  }
  const original = scripts.get(hook);
  if (!original) return;
  const { steps, render } = chain(original);
  const kept: string[] = [];
  const remaining: string[] = [];
  let moved: Step | undefined;
  for (const part of steps) {
    const found = trace(part, [hook]);
    if (!found) return;
    const migration = found.find(
      (s) => s.command.endsWith(" migrate") || s.command === moves.prisma,
    );
    if (migration) {
      if (moved || found.length !== 1) return;
      moved = migration;
    } else {
      kept.push(part);
      remaining.push(...found.map((s) => s.command));
    }
  }
  if (!moved) return;
  const tool: Tool = moved.command === moves.prisma ? "prisma" : "drizzle";
  const changes = new Map<string, string | null>([[hook, kept.length ? render(kept) : null]]);
  const build =
    hook === "build"
      ? remaining
      : trace(scripts.get("build") ?? "", ["build"])?.map((s) => s.command);
  if (!build?.at(-1)?.startsWith("next build")) return;
  // A standalone deps stage only passes node_modules to the builder.
  if (hook === "postinstall" && customClient && remaining.includes("prisma generate")) {
    if (
      remaining.length !== 1 ||
      kept[0] !== "prisma generate" ||
      build.includes("prisma generate")
    )
      return;
    changes.set("postinstall", null);
    changes.set("build", `prisma generate && ${scripts.get("build")}`);
    build.unshift("prisma generate");
  }
  return { tool, path: moved.path, command: moved.command, job: moves[tool], changes, build };
}

function chain(command: string) {
  const serial = /^(run-s|npm-run-all) (\w[\w:.-]*(?: \w[\w:.-]*)*)$/.exec(command);
  if (serial?.[2])
    return {
      steps: serial[2].split(" ").map((name) => `npm run ${name}`),
      render: (kept: string[]) => `${serial[1]} ${kept.map((part) => part.slice(8)).join(" ")}`,
    };
  return { steps: command.split(/ +&& +/), render: (kept: string[]) => kept.join(" && ") };
}

// Use JSON string spans instead of reserializing the whole manifest. Never
// print the surrounding line, which can include unrelated credentials.
function properties(node: Node) {
  if (node.type !== "ObjectExpression") throw Error();
  const fields = new Map<string, { start: number; end: number; value: Node }>();
  for (const p of node.properties) {
    if (
      p.type !== "ObjectProperty" ||
      p.key.type !== "StringLiteral" ||
      fields.has(p.key.value) ||
      p.start == null ||
      p.end == null
    )
      throw Error();
    fields.set(p.key.value, { start: p.start, end: p.end, value: p.value });
  }
  return fields;
}

export function editScripts(source: string, changes: Map<string, string | null>) {
  const scripts = properties(parseExpression(source)).get("scripts");
  if (!scripts) throw Error();
  const entries = properties(scripts.value);
  const edits = [...changes]
    .map(([key, after]) => {
      const entry = entries.get(key);
      if (entry?.value.type !== "StringLiteral" || entry.value.start == null) throw Error();
      const before = entry.value.value;
      let start = entry.value.start;
      let end = entry.end;
      if (after === null) {
        start = entry.start;
        const next = /^\s*,\s*/.exec(source.slice(end));
        if (next) end += next[0].length;
        else start -= /,\s*$/.exec(source.slice(0, start))?.[0].length ?? 0;
      }
      return { key, before, after, start, end };
    })
    .sort((a, b) => a.start - b.start);
  let text = source;
  let diff = "--- a/package.json\n+++ b/package.json\n";
  for (const { key, before, after } of edits) {
    diff += `@@ scripts.${key} @@\n-${JSON.stringify(before)}\n`;
    if (after !== null) diff += `+${JSON.stringify(after)}\n`;
  }
  for (const { start, end, after } of edits.reverse())
    text = text.slice(0, start) + (after === null ? "" : JSON.stringify(after)) + text.slice(end);
  JSON.parse(text);
  return { text, diff };
}
