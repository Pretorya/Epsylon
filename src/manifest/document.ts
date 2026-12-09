import { readFileSync, writeFileSync } from "node:fs";
import { parse, parseDocument, stringify, YAMLParseError } from "yaml";
import { MANIFEST_INVALID, ManifestValidationError, manifestIssuesToErrors } from "./errors.js";
import { coolifyApplicationUuidSchema, type ManifestV1, manifestV1Schema } from "./schema.js";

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
    document.setIn(path, valueAt(manifest, path));
  }
  const next = document.toString({ lineWidth: 100 });
  if (!sameManifest(parseManifestYaml(next), manifest)) {
    throw new Error("epsylon.yaml could not be updated without changing other fields");
  }
  writeFileSync(filePath, next, "utf8");
}

/**
 * Replaces only the `applicationUuid` line. Every other line stays as it was,
 * including comments. The value must match {@link coolifyApplicationUuidSchema}.
 */
export function writeApplicationUuid(filePath: string, uuid: string): void {
  const parsed = coolifyApplicationUuidSchema.safeParse(uuid);
  if (!parsed.success) {
    throw new ManifestValidationError([
      {
        code: MANIFEST_INVALID,
        message: parsed.error.issues[0]?.message ?? "applicationUuid is not valid",
        path: "/target/coolify/applicationUuid",
      },
    ]);
  }

  const source = readFileSync(filePath, "utf8");
  const matches = [...source.matchAll(/^([ \t]*applicationUuid:[ \t]*)(\S*)(.*)$/gm)];
  const match = matches[0];
  if (matches.length !== 1 || match?.index === undefined) {
    throw new ManifestValidationError([
      {
        code: MANIFEST_INVALID,
        message: "epsylon.yaml must contain one applicationUuid field",
        path: "/target/coolify/applicationUuid",
      },
    ]);
  }

  const next = `${source.slice(0, match.index)}${match[1] ?? ""}${uuid}${match[3] ?? ""}${source.slice(match.index + match[0].length)}`;
  const before = parseManifestYaml(source);
  const after = parseManifestYaml(next);
  before.target.coolify.applicationUuid = uuid;
  if (!sameManifest(before, after)) {
    throw new ManifestValidationError([
      {
        code: MANIFEST_INVALID,
        message: "saving applicationUuid would change another manifest field",
        path: "/target/coolify/applicationUuid",
      },
    ]);
  }
  writeFileSync(filePath, next, "utf8");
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
