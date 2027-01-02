import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { isStandaloneEdit, proposeNextConfig } from "../src/commands/next-config.js";
import { inspectNextConfig } from "../src/detectors/next-config.js";
import { autoStandalone } from "../src/local/auto-standalone.js";
import { withAutoWorkspace } from "../src/local/auto-workspace.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "epsylon-standalone-"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { next: "16" } }));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it.each([
  ["next.config.js", "module.exports = { env: { KEY: 'private-value' } };\r\n"],
  ["next.config.mjs", "export default {\n  reactStrictMode: true,\n};\n"],
  [
    "next.config.mts",
    'import { withBotId } from "botid/next/config"; export default withBotId({});',
  ],
  [
    "next.config.ts",
    `import { createMDX } from "fumadocs-mdx/next"
import type { NextConfig } from "next"

const nextConfig: NextConfig = {
  images: { dangerouslyAllowSVG: true },
}
const plugins: ((config: NextConfig) => NextConfig)[] = [createMDX()]
export default plugins.reduce((config, plugin) => plugin(config), nextConfig)`,
  ],
])("uses exactly the reviewed fix for %s inside the copy", async (file, source) => {
  const path = join(root, file);
  writeFileSync(path, source);
  chmodSync(path, 0o640);
  const inspection = inspectNextConfig(root);
  const expected = proposeNextConfig(root, inspection);
  if (expected.kind !== "edit") throw Error("Missing proposal");
  expect(isStandaloneEdit(inspection, expected)).toBe(true);
  for (const patch of [
    { file: "package.json" },
    { diff: `${expected.diff}+another line\n` },
    { text: `${expected.text}//another line` },
  ])
    expect(isStandaloneEdit(inspection, { ...expected, ...patch })).toBe(false);
  const result = await withAutoWorkspace(root, new AbortController().signal, async (copy) => {
    const change = autoStandalone(copy);
    const changed = join(copy, file);
    expect(statSync(changed).mode & 0o777).toBe(0o640);
    expect(readFileSync(changed, "utf8")).toBe(expected.text);
    expect(autoStandalone(copy)).toEqual({ file, action: "unchanged" });
    return change;
  });
  expect(result).toEqual({
    value: { file, action: "updated" },
    integrity: "unchanged",
    cleanupFailures: [],
  });
  expect(readFileSync(path, "utf8")).toBe(source);
});

it.each([
  "export default { output: 'export' }",
  "export default { output: process.env.OUTPUT }",
  "export default { distDir: 'private-value' }",
  "export default { ...other }",
  "export default { output:'standalone', output:'export' }",
  "export default () => ({})",
  "export default withBotId({})",
  "import './private-value'; export default {}",
  "export default { webpack(config) { return config } }",
  "const result = run(); export default {}",
  "export default { env: { TOKEN: readSecret() } }",
  "export default { enabled: new Function('private-value') }",
  "export default { value: globalThis.fn?.() }",
  "export default { value: globalThis.x++ }",
  "export default { value: (globalThis.x = 1) }",
])("refuses ambiguous or executable configuration %s", (source) => {
  const path = join(root, "next.config.mjs");
  writeFileSync(path, source);
  expect(() => autoStandalone(root)).toThrow(/review|standalone|default/i);
  expect(readFileSync(path, "utf8")).toBe(source);
});

it("never loads a config or creates a replacement for a hidden one", async () => {
  const marker = join(root, "executed");
  writeFileSync(
    join(root, "next.config.js"),
    `require("node:fs").writeFileSync(${JSON.stringify(marker)},"private-value"); module.exports = {};`,
  );
  expect(() => autoStandalone(root)).toThrow();
  expect(existsSync(marker)).toBe(false);
  writeFileSync(join(root, ".gitignore"), "next.config.js");
  const result = await withAutoWorkspace(root, new AbortController().signal, async (copy) =>
    autoStandalone(copy),
  );
  expect(result.error?.code).toBe("AUTO_CONFIG_UNSAFE");
  expect(existsSync(join(root, "next.config.mjs"))).toBe(false);
});
