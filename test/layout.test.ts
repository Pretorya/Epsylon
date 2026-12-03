import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Layer directories from ADR-0001. Empty dirs are not enough: each is a module. */
const layers = [
  "src/commands",
  "src/detectors",
  "src/manifest",
  "src/generators",
  "src/rules",
  "src/targets/coolify",
  "src/output",
];

describe("src layout", () => {
  it.each(layers)("has %s", (layer) => {
    expect(existsSync(join(root, layer))).toBe(true);
  });

  it("keeps the ADR entry files", () => {
    expect(existsSync(join(root, "src/cli.ts"))).toBe(true);
    expect(existsSync(join(root, "src/program.ts"))).toBe(true);
    expect(existsSync(join(root, "src/output/json.ts"))).toBe(true);
    expect(existsSync(join(root, "src/targets/target.ts"))).toBe(true);
  });
});
