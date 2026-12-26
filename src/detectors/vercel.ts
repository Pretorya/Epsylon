import { existsSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { type ManifestV1, MIDDLEWARE_FILE } from "../manifest/schema.js";
import { listSourceFiles } from "./env-scan.js";
import { hasIsr } from "./isr.js";

export type VercelFragment = Pick<ManifestV1, "vercel">;

const BLOCKING_PACKAGES = new Set(["@vercel/blob", "@vercel/kv", "@vercel/postgres"]);

const EDGE_RUNTIME = /export\s+const\s+runtime\s*=\s*['"]edge['"]/;
const NEXT_IMAGE = /from\s+['"]next\/image['"]|require\(\s*['"]next\/image['"]\s*\)/;
const UNSTABLE_CACHE = /\bunstable_cache\b/;

/**
 * Vercel surface for the manifest: crons, edge, images, cache, vendor packages, routing.
 * `impact` is `blocking` for data services (`kv`, `blob`, `postgres`) and `advisory` otherwise.
 */
export function detectVercel(cwd: string): VercelFragment {
  const config = readVercelConfig(cwd);
  const sources = listSourceFiles(cwd).flatMap((file) => {
    const path = repoRelative(cwd, file);
    return path.startsWith("public/") ? [] : [{ path, text: readFileSync(file, "utf8") }];
  });

  const edgeRoutes = sources
    .filter((source) => EDGE_RUNTIME.test(source.text))
    .map((source) => source.path)
    .sort();
  const middlewareFiles = sources
    .map(({ path }) => path)
    .filter((path) => MIDDLEWARE_FILE.test(path))
    .sort();
  const middleware = middlewareFiles.length > 0;
  const usesNextImage = sources.some((source) => NEXT_IMAGE.test(source.text));
  const isrSignals = sources
    .filter(({ path, text }) => hasIsr(path, text))
    .map((source) => source.path)
    .sort();
  const unstableCache = sources.some((source) => UNSTABLE_CACHE.test(source.text));
  const vendorServices = readVendorServices(cwd);
  const crons = readCrons(config.value);
  const redirects = jsonObjects(config.value?.redirects);
  const headers = jsonObjects(config.value?.headers);
  const rewrites = jsonObjects(config.value?.rewrites);

  return {
    vercel: {
      projectDetected:
        config.exists ||
        hasVercelTs(cwd) ||
        vendorServices.length > 0 ||
        middleware ||
        edgeRoutes.length > 0,
      crons,
      edge: { edgeRoutes, middleware, ...(middleware ? { middlewareFiles } : {}) },
      images: { usesNextImage },
      cache: { isrSignals, unstableCache },
      vendorServices,
      routing: { redirects, headers, rewrites },
    },
  };
}

function repoRelative(cwd: string, file: string): string {
  return relative(cwd, file).split(sep).join("/");
}

/** Programmatic configuration is never evaluated by init. */
export function hasVercelTs(cwd: string): boolean {
  return existsSync(join(cwd, "vercel.ts"));
}

/** Only an unambiguous JSON configuration can replace existing crons and routes. */
export function vercelConfigReadable(cwd: string): boolean {
  return !hasVercelTs(cwd) && readVercelConfig(cwd).value !== undefined;
}

/** Only field names may leave the detector. A command can contain embedded credentials. */
export function vercelCommands(cwd: string) {
  const { exists, value } = readVercelConfig(cwd);
  const fields = ["installCommand", "buildCommand"] as const;
  return {
    unreadable: exists && !value,
    overrides: fields.filter((field) => {
      const command = value?.[field];
      return typeof command === "string" && command.trim().length > 0;
    }),
  };
}

function readVercelConfig(cwd: string): {
  exists: boolean;
  value: Record<string, unknown> | undefined;
} {
  const path = join(cwd, "vercel.json");
  if (!existsSync(path)) {
    return { exists: false, value: undefined };
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!isRecord(parsed)) {
      return { exists: true, value: undefined };
    }
    return { exists: true, value: parsed };
  } catch {
    return { exists: true, value: undefined };
  }
}

function readCrons(
  config: Record<string, unknown> | undefined,
): { path: string; schedule: string }[] {
  if (!Array.isArray(config?.crons)) {
    return [];
  }
  const crons: { path: string; schedule: string }[] = [];
  for (const item of config.crons) {
    if (!isRecord(item)) {
      continue;
    }
    if (typeof item.path !== "string" || item.path.length === 0) {
      continue;
    }
    if (typeof item.schedule !== "string" || item.schedule.length === 0) {
      continue;
    }
    crons.push({ path: item.path, schedule: item.schedule });
  }
  return crons;
}

function jsonObjects(value: unknown): ManifestV1["vercel"]["routing"]["redirects"] {
  if (!Array.isArray(value)) {
    return [];
  }
  // Values come from JSON.parse, so plain objects are JSON objects.
  return value.filter(isRecord) as ManifestV1["vercel"]["routing"]["redirects"];
}

function readVendorServices(cwd: string): { package: string; impact: "blocking" | "advisory" }[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as unknown;
  } catch {
    return [];
  }
  if (!isRecord(parsed)) {
    return [];
  }
  const names = new Set<string>();
  for (const field of [parsed.dependencies, parsed.devDependencies]) {
    if (!isRecord(field)) {
      continue;
    }
    for (const name of Object.keys(field)) {
      if (name.startsWith("@vercel/")) {
        names.add(name);
      }
    }
  }
  return [...names].sort().map((name) => ({
    package: name,
    impact: BLOCKING_PACKAGES.has(name) ? "blocking" : "advisory",
  }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
