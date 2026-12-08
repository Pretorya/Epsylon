import type { ManifestV1 } from "../manifest/schema.js";
import type { GeneratedFile } from "./docker.js";

/** Module `plan` writes when `vercel.json` has redirects, headers or rewrites. */
export const ROUTING_RELATIVE_PATH = ".epsylon/vercel-routing.mjs";

type JsonValue = ManifestV1["vercel"]["routing"]["redirects"][number][string];

/**
 * `has` / `missing` condition, the same shape in `vercel.json` and `next.config`: `host` takes a
 * `value` and no `key`; the others take a `key` and an optional `value`.
 */
export type RouteCondition =
  | { type: "header" | "cookie" | "query"; key: string; value?: string }
  | { type: "host"; value: string };

interface Conditions {
  has?: RouteCondition[];
  missing?: RouteCondition[];
}

/** Next.js `Redirect`: `permanent` or `statusCode`, never both. */
export type NextRedirect = Conditions & { source: string; destination: string } & (
    | { permanent: boolean }
    | { statusCode: 301 | 302 | 303 | 307 | 308 }
  );

export interface NextHeader extends Conditions {
  source: string;
  headers: { key: string; value: string }[];
}

export interface NextRewrite extends Conditions {
  source: string;
  destination: string;
}

export type RouteKind = "redirect" | "header" | "rewrite";

/** An entry, or one of its keys, that has no `next.config` equivalent. */
export interface RouteNote {
  kind: RouteKind;
  /** Position in its `vercel.json` array, from 1. */
  index: number;
  source: string | null;
  /** `skipped`: the entry is left out. `dropped`: converted without the named keys. */
  outcome: "skipped" | "dropped";
  reason: string;
}

export interface ConvertedRouting {
  redirects: NextRedirect[];
  headers: NextHeader[];
  rewrites: NextRewrite[];
  notes: RouteNote[];
}

const STATUS_CODES = [301, 302, 303, 307, 308] as const;
const CONDITION_TYPES = ["header", "cookie", "host", "query"] as const;
const KNOWN_KEYS: Record<RouteKind, readonly string[]> = {
  redirect: ["source", "destination", "permanent", "statusCode", "has", "missing"],
  header: ["source", "headers", "has", "missing"],
  rewrite: ["source", "destination", "has", "missing"],
};

/** Convert `vercel.json` routing to `next.config` entries. Vercel redirects default to permanent. */
export function convertRouting(routing: ManifestV1["vercel"]["routing"]): ConvertedRouting {
  const notes: RouteNote[] = [];
  const redirects: NextRedirect[] = [];
  const headers: NextHeader[] = [];
  const rewrites: NextRewrite[] = [];

  routing.redirects.forEach((entry, i) => {
    const base = common("redirect", entry, i, notes);
    if (base === null) {
      return;
    }
    const destination = text(entry.destination);
    if (destination === null) {
      notes.push(skip("redirect", i, base.source, "no destination"));
      return;
    }
    const statusCode = entry.statusCode;
    if (statusCode !== undefined) {
      if (!STATUS_CODES.includes(statusCode as (typeof STATUS_CODES)[number])) {
        notes.push(
          skip(
            "redirect",
            i,
            base.source,
            `statusCode ${String(statusCode)} is not one Next.js accepts (301, 302, 303, 307, 308)`,
          ),
        );
        return;
      }
      redirects.push({
        ...base,
        destination,
        statusCode: statusCode as (typeof STATUS_CODES)[number],
      });
      return;
    }
    const permanent = entry.permanent;
    if (permanent !== undefined && typeof permanent !== "boolean") {
      notes.push(skip("redirect", i, base.source, "permanent is not true or false"));
      return;
    }
    redirects.push({ ...base, destination, permanent: permanent ?? true });
  });

  routing.headers.forEach((entry, i) => {
    const base = common("header", entry, i, notes);
    if (base === null) {
      return;
    }
    const list = Array.isArray(entry.headers) ? entry.headers : null;
    const pairs = list?.map((item) =>
      isObject(item) && typeof item.key === "string" && typeof item.value === "string"
        ? { key: item.key, value: item.value }
        : null,
    );
    if (pairs === undefined || pairs.length === 0 || pairs.some((pair) => pair === null)) {
      notes.push(
        skip("header", i, base.source, "headers must be a list of { key, value } strings"),
      );
      return;
    }
    headers.push({ ...base, headers: pairs as { key: string; value: string }[] });
  });

  (routing.rewrites ?? []).forEach((entry, i) => {
    const base = common("rewrite", entry, i, notes);
    if (base === null) {
      return;
    }
    const destination = text(entry.destination);
    if (destination === null) {
      notes.push(skip("rewrite", i, base.source, "no destination"));
      return;
    }
    rewrites.push({ ...base, destination });
  });

  return { redirects, headers, rewrites, notes };
}

/** The `.epsylon/vercel-routing.mjs` module, or nothing when no entry converted. */
export function generateRoutingFile(manifest: ManifestV1): GeneratedFile | null {
  const routing = convertRouting(manifest.vercel.routing);
  if (routing.redirects.length + routing.headers.length + routing.rewrites.length === 0) {
    return null;
  }
  const block = (name: string, entries: readonly unknown[]) =>
    `export async function ${name}() {\n  return ${JSON.stringify(entries, null, 2).replace(/\n/g, "\n  ")};\n}\n`;
  const contents = [
    "// Generated by epsylon plan from the vercel.json routing in epsylon.yaml. Rerun plan instead",
    "// of editing it. next.config imports it; see .epsylon/MIGRATION.md (Routing).",
    "",
    block("redirects", routing.redirects),
    block("headers", routing.headers),
    block("rewrites", routing.rewrites),
  ].join("\n");
  return { relativePath: ROUTING_RELATIVE_PATH, contents };
}

function common(
  kind: RouteKind,
  entry: Record<string, JsonValue>,
  i: number,
  notes: RouteNote[],
): ({ source: string } & Conditions) | null {
  const source = text(entry.source);
  if (source === null || !source.startsWith("/")) {
    notes.push(skip(kind, i, source, "source must be a path starting with /"));
    return null;
  }
  const base: { source: string } & Conditions = { source };
  for (const field of ["has", "missing"] as const) {
    if (entry[field] === undefined) {
      continue;
    }
    const conditions = readConditions(entry[field]);
    if (conditions === null) {
      notes.push(
        skip(
          kind,
          i,
          source,
          `${field} must be a list of { type, key, value? } (header, cookie, query) or { type: "host", value }`,
        ),
      );
      return null;
    }
    base[field] = conditions;
  }
  const unknown = Object.keys(entry).filter((key) => !KNOWN_KEYS[kind].includes(key));
  if (unknown.length > 0) {
    notes.push({
      kind,
      index: i + 1,
      source,
      outcome: "dropped",
      reason: `${unknown.join(", ")} ${unknown.length === 1 ? "has" : "have"} no next.config equivalent`,
    });
  }
  return base;
}

function readConditions(value: JsonValue): RouteCondition[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const conditions: RouteCondition[] = [];
  for (const item of value) {
    if (!isObject(item) || (item.value !== undefined && typeof item.value !== "string")) {
      return null;
    }
    if (item.type === "host") {
      if (typeof item.value !== "string") {
        return null;
      }
      conditions.push({ type: "host", value: item.value });
      continue;
    }
    if (
      !CONDITION_TYPES.includes(item.type as (typeof CONDITION_TYPES)[number]) ||
      typeof item.key !== "string"
    ) {
      return null;
    }
    const type = item.type as "header" | "cookie" | "query";
    conditions.push(
      typeof item.value === "string"
        ? { type, key: item.key, value: item.value }
        : { type, key: item.key },
    );
  }
  return conditions;
}

function skip(kind: RouteKind, i: number, source: string | null, reason: string): RouteNote {
  return { kind, index: i + 1, source, outcome: "skipped", reason };
}

function text(value: JsonValue | undefined): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
