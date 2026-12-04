import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { serializeManifestJsonSchema } from "../src/manifest/index.js";

const target = join(import.meta.dirname, "..", "docs", "schemas", "epsylon.manifest.schema.json");

mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, serializeManifestJsonSchema(), "utf8");
