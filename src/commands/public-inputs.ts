import { lstatSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { BOOLEAN_STRING, COOKIE_DOMAIN } from "../detectors/input-evidence.js";
import { parseDotenv } from "../env-file.js";
import type { environmentInputs } from "./environment-inputs.js";

function formatCheck(shape: typeof BOOLEAN_STRING | typeof COOKIE_DOMAIN, value: string) {
  if (!value) return "missing";
  if (shape === BOOLEAN_STRING)
    return value === "true" || value === "false" ? "matches" : "invalid";

  const host = value.replace(/^\./, "");
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
  if (
    isIP(host) ||
    host.length > 253 ||
    !host.includes(".") ||
    !host.split(".").every((part) => label.test(part))
  )
    return "invalid";
  // A syntax match does not prove registrability against the public suffix list.
  return "matches";
}

/** Inspect only the supplied file. Never merge shell values or evaluate project validators. */
export function publicInputChecks(
  file: string,
  root: string,
  inputs: ReturnType<typeof environmentInputs>,
) {
  if (!lstatSync(file).isFile()) throw Error();
  const values = parseDotenv(readFileSync(file, "utf8"), "--env-file");
  return inputs.flatMap(({ name, delivery, evidence, requirement, settings }) => {
    if (delivery !== "public-build-argument") return [];
    const hints = evidence.filter((e) => e.shape);
    if (!hints.some((e) => e.shape === BOOLEAN_STRING || e.shape === COOKIE_DOMAIN)) return [];
    const sources = [...new Set(hints.map((e) => e.source))];
    const shape = hints.find((e) => e.reason === "environment schema")?.shape;
    if (
      (shape !== BOOLEAN_STRING && shape !== COOKIE_DOMAIN) ||
      hints.some((e) => e.shape !== shape)
    )
      return [
        {
          name,
          root,
          sources,
          status: "manual",
          action: "Review the schema manually. The evidence is ambiguous.",
        },
      ];
    const status = formatCheck(shape, values.get(name) ?? "");
    let action = `Expected format: ${shape}.`;
    if (status === "missing" && !settings?.required && requirement !== "required")
      action += " Check whether this optional or conditional input is needed.";
    if (shape === COOKIE_DOMAIN && status === "matches")
      action += " Verify registrability manually.";
    return [{ name, root, sources, status, action }];
  });
}
