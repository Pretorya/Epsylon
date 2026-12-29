import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildProgram } from "../src/program.js";

const temp: string[] = [];
afterEach(() => {
  process.exitCode = undefined;
  for (const path of temp.splice(0)) rmSync(path, { recursive: true, force: true });
});

function app(nested = false) {
  const root = mkdtempSync(join(tmpdir(), "epsylon-config-"));
  temp.push(root);
  const cwd = nested ? join(root, "packages/sites/shop") : root;
  if (nested) {
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/sites/*\n");
    writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  } else writeFileSync(join(root, "package-lock.json"), "{}");
  writeFileSync(
    join(cwd, "package.json"),
    JSON.stringify({
      name: "shop",
      dependencies: { next: "16.5.0" },
      scripts: { build: "next build" },
    }),
  );
  return { root, cwd };
}

function run(cwd: string, ...args: string[]) {
  let text = "";
  function write(s: string) {
    text += s;
  }
  buildProgram({ writeOut: write, writeErr: write }).parse([...args, "--cwd", cwd], {
    from: "user",
  });
  expect(text).not.toContain("private-value");
  return { text, code: process.exitCode };
}
function fix(cwd: string, ...args: string[]) {
  const { text, code } = run(cwd, "init", "--fix-next", "--json", ...args);
  expect(text.trim().split("\n")).toHaveLength(1);
  const result = JSON.parse(text);
  expect(code, text).toBe(result.status === "success" ? 0 : 1);
  return result;
}
function findings(cwd: string) {
  const { text } = run(cwd, "doctor", "--json");
  return JSON.parse(text).data.nextConfig.findings;
}

describe("standalone diagnostics and reviewed edits (#235, #236)", () => {
  it("reports missing config and creates a reviewed file exclusively without a manifest", () => {
    const { cwd } = app();
    const before = readdirSync(cwd);
    expect(findings(cwd)).toMatchObject([
      {
        setting: "output",
        state: "missing",
        evidence: "No app config found.",
        remedy: expect.stringContaining(".next/standalone"),
      },
    ]);
    const human = run(cwd, "doctor");
    expect(human.text).toContain("next.config.mjs");
    expect(human.text).toContain(".next/standalone");
    expect(human.text).toContain("init --fix-next");
    const { previewId, diff } = fix(cwd).data;
    expect(diff).toContain("--- /dev/null\n+++ b/next.config.mjs\n@@");
    expect(fix(cwd, "--dry-run").data).toMatchObject({ previewId, diff });
    expect(readdirSync(cwd)).toEqual(before);
    expect(run(cwd, "init", "--fix-next", "--apply", previewId).text).toContain("applied");
    expect(findings(cwd)).toMatchObject([{ state: "compatible" }]);
    expect(fix(cwd, "--apply", previewId).data.action).toBe("unchanged");
    expect(readdirSync(cwd)).toEqual([...before, "next.config.mjs"].sort());
  });
  it.each([
    ["next.config.js", "module.exports = { token: 'private-value' };"],
    [
      "next.config.ts",
      "import type { NextConfig } from 'next';\r\nconst config: NextConfig = {\r\n  // private-value\r\n  reactStrictMode: true,\r\n};\r\nexport default config;\r\n",
    ],
    ["next.config.mjs", "export default { /* private-value */ trailingSlash: true };"],
    ["next.config.ts", "export default { /* private-value */ } satisfies NextConfig;"],
  ])("preserves unrelated source, permissions and syntax in %s", (name, source) => {
    const { cwd } = app();
    const path = join(cwd, name);
    writeFileSync(path, source, { mode: 0o640 });
    const { previewId, diff } = fix(cwd).data;
    expect(diff).toContain('+  output: "standalone",');
    expect(run(cwd, "init", "--fix-next").text).toContain(`--apply ${previewId}`);
    expect(readFileSync(path, "utf8")).toBe(source);
    expect(fix(cwd, "--apply", previewId).data.action).toBe("applied");
    const written = readFileSync(path, "utf8");
    const nl = source.includes("\r\n") ? "\r\n" : "\n";
    expect(
      written.replace(`${nl}  output: "standalone",${source.includes(`{${nl}`) ? "" : nl}`, ""),
    ).toBe(source);
    expect(statSync(path).mode & 0o777).toBe(0o640);
    expect(findings(cwd)).toMatchObject([{ state: "compatible" }]);
    expect(fix(cwd).data.action).toBe("unchanged");
  });

  it.each(["next.config.mjs", "next.config.js", "next.config.ts", "next.config.mts", "absent"])(
    "traces from the selected nested app with %s",
    (name) => {
      const { root, cwd } = app(true);
      writeFileSync(join(root, "next.config.js"), 'module.exports={output:"export"}');
      if (name !== "absent")
        writeFileSync(
          join(cwd, name),
          name.endsWith(".js")
            ? "module.exports = {};"
            : 'export default { output: "standalone" };',
        );
      expect(fix(root).status).toBe("error");
      expect(findings(cwd)[1]).toMatchObject({
        state: "missing",
        setting: "outputFileTracingRoot",
      });
      const { previewId, diff } = fix(cwd).data;
      expect(diff).toContain('"../../.."');
      expect(fix(cwd, "--apply", previewId).data.action).toBe("applied");
      expect(findings(cwd)).toMatchObject([{ state: "compatible" }, { state: "compatible" }]);
      expect(fix(cwd).data.action).toBe("unchanged");
      expect(readFileSync(join(root, "next.config.js"), "utf8")).toBe(
        'module.exports={output:"export"}',
      );
    },
  );

  it.each([
    ["module.exports = { output: 'export' }", "incompatible"],
    ["module.exports = { output: process.env.MODE }", "indeterminate"],
    ["module.exports = { output: false }", "incompatible"],
    ["module.exports = withPlugin({})", "indeterminate"],
    ["module.exports = { ...base }", "indeterminate"],
    ["module.exports = { [key]: true }", "indeterminate"],
    ["module.exports = { output: 'standalone', output: 'export' }", "indeterminate"],
    ["const config = {}; config.output = 'export'; module.exports = config", "indeterminate"],
    ["module.exports = { invalid syntax", "indeterminate"],
  ])("refuses unsafe edits for %s", (code, state) => {
    const { cwd } = app();
    const path = join(cwd, "next.config.js");
    const source = `${code} // private-value`;
    writeFileSync(path, source);
    expect(findings(cwd)[0].state).toBe(state);
    const doctor = run(cwd, "doctor");
    expect(doctor.text).toContain(`output ${state}`);
    expect(doctor.text).toContain(
      state === "incompatible" ? "[error] next-config" : "[warning] next-config",
    );
    expect(fix(cwd).errors[0].message).toContain("standalone");
    expect(readFileSync(path, "utf8")).toBe(source);
  });
  it("never executes project code or discloses source in errors", () => {
    const { cwd } = app();
    const marker = join(cwd, "executed");
    writeFileSync(
      join(cwd, "next.config.js"),
      `require("fs").writeFileSync(${JSON.stringify(marker)},"private-value"); module.exports = {}`,
    );
    expect(findings(cwd)[0].state).toBe("indeterminate");
    expect(run(cwd, "init", "--fix-next").code).toBe(1);
    expect(existsSync(marker)).toBe(false);
  });
  it.each([
    ['path.resolve(__dirname,"../../..")', "compatible"],
    ["__dirname", "incompatible"],
    ['path.join(__dirname,"..")', "incompatible"],
    ['path.resolve(process.cwd(),"../../..")', "indeterminate"],
    ["path.resolve(__dirname,process.env.ROOT)", "indeterminate"],
    ['"private-value"', "incompatible"],
  ])("checks workspace tracing in %s", (expression, state) => {
    const { cwd } = app(true);
    writeFileSync(
      join(cwd, "next.config.js"),
      `const path = require("node:path"); module.exports={output:"standalone",outputFileTracingRoot:${expression}}`,
    );
    expect(findings(cwd)[1].state).toBe(state);
    expect(fix(cwd).status).toBe(state === "compatible" ? "success" : "error");
  });
  it("does not force standalone into a conflicting build directory", () => {
    const { cwd } = app();
    writeFileSync(join(cwd, "next.config.js"), "module.exports={distDir:'private-value'}");
    expect(findings(cwd)[1]).toMatchObject({ setting: "distDir", state: "incompatible" });
    expect(fix(cwd).errors[0].message).toContain("distDir");
  });
  it("refuses changed files, links and ambiguous config names", () => {
    const { cwd } = app();
    const path = join(cwd, "next.config.js");
    writeFileSync(path, "module.exports = {}");
    const { previewId } = fix(cwd).data;
    const source = "module.exports = { trailingSlash: true }";
    writeFileSync(path, source);
    expect(fix(cwd, "--apply", previewId).errors[0].message).toContain("mismatch");
    const other = join(cwd, "next.config.mjs");
    symlinkSync(path, other);
    expect(fix(cwd).status).toBe("error");
    expect(readFileSync(path, "utf8")).toBe(source);
    rmSync(path);
    expect(fix(cwd).status).toBe("error");
    expect(existsSync(path)).toBe(false);
  });
  it("keeps manifest and config write modes separate", () => {
    const { cwd } = app();
    for (const flags of [
      ["--apply", "id"],
      ["--fix-next", "--apply", "id", "--dry-run"],
      ["--fix-next", "--force"],
      ["--fix-next", "--target", "coolify"],
      ["--fix-next", "--update"],
    ])
      expect(run(cwd, "init", ...flags).code).toBe(1);
    expect(existsSync(join(cwd, "epsylon.yaml"))).toBe(false);
    expect(run(cwd, "init").code).toBe(0);
    const path = join(cwd, "epsylon.yaml");
    const before = readFileSync(path, "utf8");
    expect(run(cwd, "plan").code).toBe(0);
    expect(existsSync(join(cwd, "next.config.mjs"))).toBe(false);
    expect(fix(cwd, "--apply", fix(cwd).data.previewId).status).toBe("success");
    expect(readFileSync(path, "utf8")).toBe(before);
  });
});
