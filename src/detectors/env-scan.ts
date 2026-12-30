import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { isPostgresUrl } from "../manifest/environment.js";
import { type BuildInputs, buildScripts, inspectSource } from "./build-inputs.js";
import type { DatabaseQuery } from "./database-queries.js";
import type { SourceReview } from "./source-review.js";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const EXAMPLE_FILES = [".env.example", ".env.local.example"] as const;
const SKIP_DIRECTORIES = new Set(["node_modules", ".git", "dist", ".next", "coverage", ".epsylon"]);
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);

export interface EnvUsage {
  buildInputs: BuildInputs;
  databaseQueries: DatabaseQuery[];
  /** Names from example files or Prisma configuration. Values are discarded. */
  declared: ReadonlySet<string>;
  /** Names read in source through `process.env` or `import.meta.env`. */
  referenced: ReadonlySet<string>;
  /** References outside test suites, scripts and tool configuration. */
  application: ReadonlySet<string>;
  prismaAccelerate: boolean;
  /** Literal datasource providers and dialects only. Never import project configuration. */
  databaseProviders: ReadonlySet<string>;
}

function isTooling(path: string): boolean {
  return (
    /(^|\/)(?:__tests__|__mocks__|tests?|specs?|e2e|cypress|scripts?|tools?|\.storybook|\.github)\//i.test(
      path,
    ) ||
    /(?:^|[./])(?:test|spec|stories)\.[cm]?[jt]sx?$/i.test(path) ||
    /\.(?:config|setup)\.[cm]?[jt]sx?$/i.test(path)
  );
}

/** Names only. Example values are never returned. */
export function scanEnv(cwd: string, review?: SourceReview, prefix = ""): EnvUsage {
  const declared = new Set<string>();
  for (const file of EXAMPLE_FILES) {
    for (const name of readExampleNames(join(cwd, file))) {
      declared.add(name);
      review?.add(name, {
        source: prefix + file,
        phase: "unknown",
        requirement: "unknown",
        reason: "example name only",
      });
    }
  }

  const referenced = new Set<string>();
  const application = new Set<string>();
  const buildInputs: BuildInputs = new Map();
  const scripts = buildScripts(cwd, buildInputs);
  review?.scripts(buildInputs, prefix);
  const databaseQueries: DatabaseQuery[] = [];
  let prismaAccelerate = false;
  const databaseProviders = new Set<string>();
  for (const file of listSourceFiles(cwd)) {
    const text = readFileSync(file, "utf8");
    const path = relative(cwd, file).split(sep).join("/");
    const script = scripts.has(path);
    const tooling = script || isTooling(path);
    const prismaConfig = /^prisma\.config\.[cm]?[jt]s$/.test(path);
    const drizzleConfig = /^drizzle\.config\.[cm]?[jt]s$/.test(path);
    if (drizzleConfig) {
      const config = withoutComments(text);
      for (const match of config.matchAll(
        /(?:\bdialect\b|["']dialect["'])\s*:\s*["'](postgresql|mysql|sqlite|turso|libsql)["']/g,
      )) {
        if (match[1]) databaseProviders.add(match[1]);
      }
    }
    if (prismaConfig) {
      for (const match of text.matchAll(/\benv\(\s*["']([A-Za-z_]\w*)["']\s*\)/g)) {
        const name = match[1];
        if (name && isPostgresUrl(name)) declared.add(name);
      }
    }
    if (!tooling && /['"]@prisma\/extension-accelerate['"]|\bwithAccelerate\s*\(/.test(text)) {
      prismaAccelerate = true;
    }
    inspectSource(
      path,
      text,
      script,
      !tooling,
      buildInputs,
      databaseQueries,
      (name, fallback) => {
        referenced.add(name);
        if (!tooling && !fallback) application.add(name);
        else if (
          !tooling ||
          /^next\.config\.[cm]?[jt]s$/.test(path) ||
          ((prismaConfig || drizzleConfig) && isPostgresUrl(name))
        )
          declared.add(name);
      },
      review,
      prefix,
    );
  }

  // Prisma can be the only consumer of a direct URL.
  for (const file of ["prisma/schema.prisma", "schema.prisma"]) {
    let text: string;
    try {
      if (file.startsWith("prisma/") && !lstatSync(join(cwd, "prisma")).isDirectory()) continue;
      if (!lstatSync(join(cwd, file)).isFile()) continue;
      text = readFileSync(join(cwd, file), "utf8");
    } catch (error) {
      if (isEnoent(error)) continue;
      throw error;
    }
    text = withoutComments(text);
    for (const match of text.matchAll(/\bprovider\s*=\s*"(postgresql|mysql|sqlite)"/g)) {
      if (match[1]) databaseProviders.add(match[1]);
    }
    for (const match of text.matchAll(
      /^\s*(?:url|directUrl)\s*=\s*env\(\s*"([A-Za-z_]\w*)"\s*\)/gm,
    )) {
      const name = match[1];
      if (name && isPostgresUrl(name)) {
        referenced.add(name);
        application.add(name);
        review?.add(name, {
          source: prefix + file,
          phase: "unknown",
          requirement: "unknown",
          reason: "Prisma datasource",
        });
      }
    }
  }
  const query = databaseQueries.find((q) => q.phase === "prerender" || q.phase === "build-query");
  if (
    query &&
    (application.has("DATABASE_URL") || declared.has("DATABASE_URL")) &&
    !buildInputs.has("DATABASE_URL")
  ) {
    buildInputs.set("DATABASE_URL", {
      source: query.source,
      reason: query.evidence,
      queryPhase: query.phase,
      confidence: "possible",
    });
  }
  return {
    declared,
    referenced,
    application,
    prismaAccelerate,
    databaseProviders,
    buildInputs,
    databaseQueries,
  };
}

/** Keep quoted URLs intact when removing examples in comments. */
export function withoutComments(text: string): string {
  return text.replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (token) => (token.startsWith("/") ? " " : token),
  );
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
  return (
    isPostgresUrl(name) ||
    /SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|DATABASE|POSTGRES|^PG[A-Z0-9_]|API_KEY|KV_/i.test(
      name,
    )
  );
}

function readExampleNames(filePath: string): string[] {
  try {
    if (!lstatSync(filePath).isFile()) return [];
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
