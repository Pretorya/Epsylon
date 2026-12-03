import { readFileSync, writeFileSync } from "node:fs";
import { parse, stringify, YAMLParseError } from "yaml";
import { MANIFEST_INVALID, ManifestValidationError, manifestIssuesToErrors } from "./errors.js";
import { type ManifestV1, manifestV1Schema } from "./schema.js";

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
