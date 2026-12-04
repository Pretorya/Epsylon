import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const EXAMPLE_FILES = [".env.example", ".env.local.example"] as const;
const SKIP_DIRECTORIES = new Set(["node_modules", ".git", "dist", ".next", "coverage", ".epsylon"]);
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);

const SOURCE_PATTERNS = [
  /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
  /process\.env\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\]/g,
  /import\.meta\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
  /import\.meta\.env\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\]/g,
];

export interface EnvUsage {
  /** Names listed in `.env.example` or `.env.local.example`. Values are discarded. */
  declared: ReadonlySet<string>;
  /** Names read in source through `process.env` or `import.meta.env`. */
  referenced: ReadonlySet<string>;
}

/** Names only. Example values are never returned. */
export function scanEnv(cwd: string): EnvUsage {
  const declared = new Set<string>();
  for (const file of EXAMPLE_FILES) {
    for (const name of readExampleNames(join(cwd, file))) {
      declared.add(name);
    }
  }

  const referenced = new Set<string>();
  for (const file of listSourceFiles(cwd)) {
    const text = readFileSync(file, "utf8");
    for (const pattern of SOURCE_PATTERNS) {
      pattern.lastIndex = 0;
      for (const match of text.matchAll(pattern)) {
        const name = match[1];
        if (name !== undefined) {
          referenced.add(name);
        }
      }
    }
  }

  return { declared, referenced };
}

export function parseEnvExample(text: string): string[] {
  const names: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const body = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const equals = body.indexOf("=");
    const name = (equals === -1 ? body : body.slice(0, equals)).trim();
    if (ENV_NAME.test(name)) {
      names.push(name);
    }
  }
  return names;
}

/**
 * Public names are not secrets. Other names are secret when they look like a
 * credential, a connection URL, or a Postgres/KV setting. Otherwise false.
 */
export function isSecretEnvName(name: string): boolean {
  if (name.startsWith("NEXT_PUBLIC_") || name.startsWith("PUBLIC_")) {
    return false;
  }
  return /SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|DATABASE|POSTGRES|^PG[A-Z0-9_]|API_KEY|KV_/i.test(
    name,
  );
}

function readExampleNames(filePath: string): string[] {
  try {
    return parseEnvExample(readFileSync(filePath, "utf8"));
  } catch (error) {
    if (isEnoent(error)) {
      return [];
    }
    throw error;
  }
}

/** Source files under `cwd`, skipping dependencies and build output. */
export function listSourceFiles(cwd: string): string[] {
  const files: string[] = [];
  walk(cwd, files);
  return files;
}

function listDirectory(directory: string) {
  return readdirSync(directory, { withFileTypes: true, encoding: "utf8" });
}

function walk(directory: string, files: string[]): void {
  let listing: ReturnType<typeof listDirectory>;
  try {
    listing = listDirectory(directory);
  } catch (error) {
    if (isEnoent(error)) {
      return;
    }
    throw error;
  }

  for (const entry of listing) {
    if (SKIP_DIRECTORIES.has(entry.name) || entry.isSymbolicLink()) {
      continue;
    }
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      walk(path, files);
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(extname(entry.name))) {
      files.push(path);
    }
  }
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
