import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, matchesGlob, relative, resolve, sep } from "node:path";
import { parse } from "yaml";

const SKIP = new Set(["node_modules", ".git", ".turbo", ".next", ".epsylon", "dist", "coverage"]);

function readWorkspace(file: string) {
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

function workspacePatterns(dir: string, read = readWorkspace): string[] | undefined {
  const file = join(dir, "pnpm-workspace.yaml");
  let config: unknown;
  try {
    const source = read(file);
    if (source === undefined) return undefined;
    config = parse(source);
  } catch {
    throw new Error("Cannot parse pnpm-workspace.yaml. Check the workspace package patterns.");
  }
  if (!config || typeof config !== "object" || !("packages" in config)) return [];
  const { packages } = config;
  if (!Array.isArray(packages) || packages.some((pattern) => typeof pattern !== "string"))
    throw new Error("Expected a list of package patterns in pnpm-workspace.yaml.");
  return packages.map((pattern) => pattern.replace(/^(!?)\.\//, "$1").replace(/\/+$/, ""));
}

function included(path: string, patterns: string[]): boolean {
  return (
    patterns.some((pattern) => !pattern.startsWith("!") && matchesGlob(path, pattern)) &&
    !patterns.some((pattern) => pattern.startsWith("!") && matchesGlob(path, pattern.slice(1)))
  );
}

/** Match a member against the nearest workspace, without crossing a Git boundary. */
export function workspaceRoot(cwd: string, read = readWorkspace): string {
  const app = resolve(cwd);
  if (existsSync(join(app, "pnpm-workspace.yaml")) || existsSync(join(app, ".git"))) return app;
  for (let dir = dirname(app); ; dir = dirname(dir)) {
    const patterns = workspacePatterns(dir, read);
    if (patterns) return included(relative(dir, app).split(sep).join("/"), patterns) ? dir : app;
    if (existsSync(join(dir, ".git")) || dirname(dir) === dir) return app;
  }
}

/** Walk actual directories only. Untrusted glob patterns never become file paths. */
export function workspaceMembers(cwd: string): string[] {
  const patterns = workspacePatterns(cwd);
  if (!patterns?.length) return [];
  const members: string[] = [];
  function visit(dir: string, globs: string[]) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || SKIP.has(entry.name)) continue;
      const child = join(dir, entry.name);
      if (existsSync(join(child, ".git")) || existsSync(join(child, "pnpm-workspace.yaml")))
        continue;
      const path = relative(cwd, child).split(sep).join("/");
      if (included(path, globs) && existsSync(join(child, "package.json"))) members.push(path);
      visit(child, globs);
    }
  }
  visit(cwd, patterns);
  return members.sort();
}
