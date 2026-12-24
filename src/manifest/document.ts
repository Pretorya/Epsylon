import { readFileSync, writeFileSync } from "node:fs";
import { parse, parseDocument, stringify, YAMLParseError } from "yaml";
import { MANIFEST_INVALID, ManifestValidationError, manifestIssuesToErrors } from "./errors.js";
import { HOST_ID_FIELDS, manifestHost } from "./host.js";
import {
  coolifyApplicationUuidSchema,
  dokployIdSchema,
  type ManifestV1,
  manifestV1Schema,
} from "./schema.js";

export const MANIFEST_FILENAME = "epsylon.yaml";

export function parseManifestYaml(source: string): ManifestV1 {
  let value: unknown;
  try {
    value = parse(source, { uniqueKeys: true });
  } catch (error) {
    if (error instanceof YAMLParseError) {
      throw new ManifestValidationError([yamlSyntaxError(error)]);
    }
    throw error;
  }
  return parseManifestValue(value);
}

export function serializeManifestYaml(manifest: ManifestV1): string {
  const parsed = parseManifestValue(manifest);
  const text = stringify(parsed, { lineWidth: 100 });
  return text.endsWith("\n") ? text : `${text}\n`;
}

export function readManifestFile(filePath: string): ManifestV1 {
  return parseManifestYaml(readFileSync(filePath, "utf8"));
}

/** Validates first, so a rejected manifest leaves any existing file untouched. */
export function writeManifestFile(filePath: string, manifest: ManifestV1): void {
  const yaml = serializeManifestYaml(manifest);
  writeFileSync(filePath, yaml, "utf8");
}

/**
 * Writes `manifest` over the YAML text `source` by replacing only the fields at `paths`
 * (ADR-0010). Comments and key order elsewhere stay as they were. The result must parse back to
 * `manifest`; otherwise nothing is written.
 */
export function writeManifestFields(
  filePath: string,
  source: string,
  manifest: ManifestV1,
  paths: readonly (readonly string[])[],
): void {
  const document = parseDocument(source, { uniqueKeys: true });
  for (const path of paths) {
    const value = valueAt(manifest, path);
    if (value === undefined) {
      document.deleteIn(path);
    } else {
      document.setIn(path, value);
    }
  }
  const next = document.toString({ lineWidth: 100 });
  if (!sameManifest(parseManifestYaml(next), manifest)) {
    throw new Error("epsylon.yaml could not be updated without changing other fields");
  }
  writeFileSync(filePath, next, "utf8");
}

/**
 * Saves the application `deploy` created: replaces only the line of the host's field
 * (`applicationUuid`, or `composeId` on Dokploy). Every other line stays as it was, comments
 * included.
 */
export function writeApplicationUuid(filePath: string, uuid: string): void {
  writeHostId(filePath, "application", uuid);
}

/**
 * Saves the database `deploy` created (ADR-0011): replaces the line of the host's field, or adds
 * one right after the application's with the same indentation when an earlier manifest has none.
 */
export function writeDatabaseUuid(filePath: string, uuid: string): void {
  writeHostId(filePath, "database", uuid);
}

export function writeMigrationId(filePath: string, id: string): void {
  writeHostId(filePath, "migration", id);
}

function writeHostId(
  filePath: string,
  kind: "application" | "database" | "migration",
  id: string,
): void {
  const source = readFileSync(filePath, "utf8");
  const before = parseManifestYaml(source);
  const host = manifestHost(before).id;
  const field = HOST_ID_FIELDS[host][kind];
  const path = `/target/${host}/${field}`;
  const schema = host === "coolify" ? coolifyApplicationUuidSchema : dokployIdSchema;
  const parsed = schema.safeParse(id);
  if (!parsed.success) {
    throw new ManifestValidationError([
      {
        code: MANIFEST_INVALID,
        message: parsed.error.issues[0]?.message ?? `${field} is not valid`,
        path,
      },
    ]);
  }

  // YAML reads an unquoted Dokploy id such as `12e5` as a number (ADR-0012).
  const value = host === "coolify" ? id : `"${id}"`;
  const anchor = kind !== "application" ? HOST_ID_FIELDS[host].application : null;
  const next = replaceOrInsertField(source, field, value, anchor, path);
  const after = parseManifestYaml(next);
  (before.target[host] as Record<string, unknown>)[field] = id;
  if (!sameManifest(before, after)) {
    throw new ManifestValidationError([
      {
        code: MANIFEST_INVALID,
        message: `saving ${field} would change another manifest field`,
        path,
      },
    ]);
  }
  writeFileSync(filePath, next, "utf8");
}

/** `anchorField`: where to insert a missing field, or `null` when it must already be there. */
function replaceOrInsertField(
  source: string,
  field: string,
  value: string,
  anchorField: string | null,
  path: string,
): string {
  const lines = (name: string) => [
    ...source.matchAll(new RegExp(`^([ \\t]*${name}:[ \\t]*)(\\S*)(.*)$`, "gm")),
  ];
  const matches = lines(field);
  const match = matches[0];
  if (matches.length === 1 && match?.index !== undefined) {
    return `${source.slice(0, match.index)}${match[1] ?? ""}${value}${match[3] ?? ""}${source.slice(match.index + match[0].length)}`;
  }
  const anchors = anchorField === null ? [] : lines(anchorField);
  const anchor = anchors[0];
  if (matches.length === 0 && anchors.length === 1 && anchor?.index !== undefined) {
    const indent = /^[ \t]*/.exec(anchor[0])?.[0] ?? "";
    const end = anchor.index + anchor[0].length;
    return `${source.slice(0, end)}\n${indent}${field}: ${value}${source.slice(end)}`;
  }
  throw new ManifestValidationError([
    {
      code: MANIFEST_INVALID,
      message: `epsylon.yaml must contain one ${field} field`,
      path,
    },
  ]);
}

function parseManifestValue(value: unknown): ManifestV1 {
  if (!isMapping(value)) {
    throw new ManifestValidationError([
      {
        code: MANIFEST_INVALID,
        message: "manifest must be a YAML mapping",
        path: "",
      },
    ]);
  }

  const result = manifestV1Schema.safeParse(value);
  if (!result.success) {
    throw new ManifestValidationError(manifestIssuesToErrors(result.error.issues));
  }
  return result.data;
}

function valueAt(manifest: ManifestV1, path: readonly string[]): unknown {
  let current: unknown = manifest;
  for (const segment of path) {
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function sameManifest(left: ManifestV1, right: ManifestV1): boolean {
  return serializeManifestYaml(left) === serializeManifestYaml(right);
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function yamlSyntaxError(error: YAMLParseError): {
  code: typeof MANIFEST_INVALID;
  message: string;
  path: string;
} {
  const line = error.linePos?.[0]?.line;
  const detail = error.message;
  const message =
    line === undefined
      ? `YAML syntax error: ${detail}`
      : `YAML syntax error at line ${line}: ${detail}`;
  return { code: MANIFEST_INVALID, message, path: "" };
}
