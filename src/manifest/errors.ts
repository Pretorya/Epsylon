import type { $ZodIssue } from "zod/v4/core";

/** JSON envelope code for a manifest that failed validation (ADR-0003, ADR-0004). */
export const MANIFEST_INVALID = "MANIFEST_INVALID";

export interface ManifestError {
  code: typeof MANIFEST_INVALID;
  message: string;
  /** JSON Pointer (RFC 6901). Empty string is the whole document. */
  path: string;
}

export class ManifestValidationError extends Error {
  readonly errors: readonly ManifestError[];

  constructor(errors: readonly ManifestError[]) {
    super(errors[0]?.message ?? "manifest is invalid");
    this.name = "ManifestValidationError";
    this.errors = errors;
  }
}

/** Converts a Zod path to a JSON Pointer. `~` and `/` in keys are escaped. */
export function toJsonPointer(path: readonly PropertyKey[]): string {
  const segments: string[] = [];
  for (const segment of path) {
    if (typeof segment === "symbol") {
      continue;
    }
    segments.push(String(segment).replaceAll("~", "~0").replaceAll("/", "~1"));
  }
  if (segments.length === 0) {
    return "";
  }
  return `/${segments.join("/")}`;
}

export function manifestIssuesToErrors(issues: readonly $ZodIssue[]): ManifestError[] {
  const errors: ManifestError[] = [];
  for (const issue of issues) {
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) {
        errors.push({
          code: MANIFEST_INVALID,
          message: `Unrecognized key: "${key}"`,
          path: toJsonPointer([...issue.path, key]),
        });
      }
      continue;
    }
    errors.push({
      code: MANIFEST_INVALID,
      message: issue.message,
      path: toJsonPointer(issue.path),
    });
  }
  return errors;
}
