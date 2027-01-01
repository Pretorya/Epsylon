import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import { MANIFEST_FILENAME as file, parseManifestYaml } from "../manifest/document.js";
import type { ManifestV1 } from "../manifest/schema.js";

// Insert before an existing key on its own line. Never reserialize operator YAML
// or put adjacent comments, credentials or other settings in the diff.
export function manifestInsertion(
  cwd: string,
  inputs: string[],
  source: string,
  expected: ManifestV1,
  path: (string | number)[],
  setting: string,
  reason: string,
) {
  const block = parseDocument(source).getIn(path, true);
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const candidates =
    isMap(block) && !block.flow
      ? block.items.flatMap(({ key }) => (isScalar(key) && key.range ? [key.range[0]] : []))
      : isSeq(block) && block.range
        ? [block.range[0]]
        : [];
  for (const offset of candidates) {
    const start = source.lastIndexOf("\n", offset - 1) + 1;
    const prefix = source.slice(start, offset);
    let indent = prefix;
    let removed = "";
    let inserted = setting;
    if (isSeq(block) && block.flow) {
      // Only replace an empty list on a plain, uncommented line.
      if (!/^ +variables: $/.test(prefix) || !/^\[\](?:\r?\n|$)/.test(source.slice(offset)))
        continue;
      removed = `${prefix}[]`;
      indent = prefix.slice(0, -"variables: ".length);
      inserted = `variables:\n  ${setting}`;
    }
    if (!/^ +$/.test(indent)) continue;
    const line = indent + inserted;
    const text =
      source.slice(0, start) +
      line.replaceAll("\n", newline) +
      (removed ? "" : newline) +
      source.slice(start + removed.length);
    if (!isDeepStrictEqual(parseManifestYaml(text), expected)) break;
    const n = source.slice(0, start).split("\n").length;
    const diff = `--- a/${file}\n+++ b/${file}\n@@ -${removed ? n : n - 1},${removed ? 1 : 0} +${n},${line.split("\n").length} @@\n${removed ? `-${removed}\n` : ""}+${line.replaceAll("\n", "\n+")}\n`;
    const mode = lstatSync(join(cwd, file)).mode & 0o777;
    const id = createHash("sha256")
      .update(JSON.stringify(["fix/manifest/v1", cwd, inputs, mode, path, diff, reason]))
      .digest("hex");
    return { kind: "edit" as const, file, reason, text, diff, mode, id };
  }
  return {
    kind: "manual" as const,
    file,
    reason:
      "Review YAML layout, aliases and inline mappings manually. Use a separate block for the selected setting.",
  };
}
