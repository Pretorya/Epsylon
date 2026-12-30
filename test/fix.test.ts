import {
  chmodSync,
  existsSync,
  fchmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/program.js";

vi.mock(import("node:fs"), async (original) => {
  const fs = await original();
  return { ...fs, renameSync: vi.fn(fs.renameSync), fchmodSync: vi.fn(fs.fchmodSync) };
});

let root: string;
const pkg = JSON.stringify({ dependencies: { next: "16" }, description: "private-value" });
const source = 'export default { env: { KEY: "private-value" } };\r\n';
const file = "next.config.mjs";

function member(path: string) {
  const app = join(root, path);
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, "package.json"), pkg);
  return app;
}

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "epsylon-fix-"));
  member(".");
});

afterEach(() => {
  process.exitCode = undefined;
  rmSync(root, { recursive: true, force: true });
});

function cli(cwd: string, ...args: string[]) {
  let out = "";
  let err = "";
  buildProgram({
    writeOut: (chunk) => {
      out += chunk;
    },
    writeErr: (chunk) => {
      err += chunk;
    },
  }).parse(["fix", "--cwd", cwd, ...args], { from: "user" });
  expect(out + err).not.toContain("private-value");
  return { out, err, code: process.exitCode };
}

function fix(cwd: string, ...args: string[]) {
  const { out, err, code } = cli(cwd, "--json", ...args);
  expect(err).toBe("");
  expect(out.trim().split("\n")).toHaveLength(1);
  const result = JSON.parse(out);
  expect(result).toMatchObject({ schemaVersion: 1, command: "fix" });
  expect(code).toBe(result.status === "success" ? 0 : 1);
  return result;
}

describe("reviewed fixes (#261, #262)", () => {
  it("previews a stable masked diff, applies it once and preserves unrelated edits and permissions", () => {
    const path = join(root, file);
    writeFileSync(path, source);
    chmodSync(path, 0o640);
    const before = readdirSync(root);
    const { data } = fix(root);
    expect(data).toMatchObject({
      action: "preview",
      app: root,
      file,
      reason: expect.stringContaining(".next/standalone"),
      previewId: expect.any(String),
      diff: expect.stringContaining("--- a/next.config.mjs\n+++ b/next.config.mjs\n@@"),
    });
    expect(data.diff).toContain("[unchanged]");
    expect(data.diff).toContain('+  output: "standalone",');
    expect(fix(root).data).toEqual(data);
    const { out } = cli(root);
    expect(out).toContain(data.diff);
    expect(out).toContain(`epsylon fix --apply ${data.previewId}`);
    expect(readFileSync(path, "utf8")).toBe(source);
    expect(readdirSync(root)).toEqual(before);
    writeFileSync(join(root, "epsylon.yaml"), "private-value");
    expect(fix(root, "--apply", data.previewId).data).toMatchObject({ action: "applied", file });
    expect(statSync(path).mode & 0o777).toBe(0o640);
    expect(readFileSync(path, "utf8")).toBe(
      source.replace("{", '{\r\n  output: "standalone",\r\n'),
    );
    expect(readFileSync(join(root, "epsylon.yaml"), "utf8")).toBe("private-value");
    expect(fix(root).data).toMatchObject({
      action: "unchanged",
      file,
      app: root,
      reason: expect.any(String),
      next: expect.stringContaining("doctor"),
    });
    expect(fix(root, "--apply", data.previewId).errors[0].code).toBe("FIX_PREVIEW_MISMATCH");
  });

  it("binds a creation to one workspace app, including its workspace and package inputs", () => {
    rmSync(join(root, "package.json"));
    const workspace = join(root, "pnpm-workspace.yaml");
    const patterns = "packages:\n  - apps/*\n";
    writeFileSync(workspace, patterns);
    const web = member("apps/web");
    const other = member("apps/other");
    expect(fix(root).errors[0].message).toContain("--cwd");
    const { previewId, diff } = fix(web).data;
    expect(diff).toContain("--- /dev/null");
    expect(diff).toContain('outputFileTracingRoot: epsylonResolve(import.meta.dirname, "../..")');
    expect(fix(other).data.previewId).not.toBe(previewId);
    expect(fix(other, "--apply", previewId).status).toBe("error");
    writeFileSync(workspace, `${patterns}# private-value\n`);
    expect(fix(web, "--apply", previewId).status).toBe("error");
    writeFileSync(workspace, patterns);
    writeFileSync(join(web, "package.json"), pkg.replace("16", "15"));
    expect(fix(web, "--apply", previewId).status).toBe("error");
    expect(readdirSync(web)).toEqual(["package.json"]);
    expect(cli(web, "--apply", fix(web).data.previewId).out).toContain(`${file} applied`);
    expect(fix(web).data.action).toBe("unchanged");
    expect(existsSync(join(other, file))).toBe(false);
    expect(existsSync(join(root, file))).toBe(false);
  });

  it.each(["modified", "deleted", "chmod", "duplicate", "symlink", "hardlink"])(
    "rejects a %s target before writing",
    (change) => {
      const path = join(root, file);
      writeFileSync(path, source);
      const { previewId } = fix(root).data;
      const other = join(root, "other");
      writeFileSync(other, source);
      if (change === "modified") writeFileSync(path, `${source}// edited`);
      if (change === "chmod") chmodSync(path, (statSync(path).mode & 0o777) ^ 0o100);
      if (change === "duplicate") writeFileSync(join(root, "next.config.ts"), source);
      if (change === "hardlink") linkSync(path, join(root, "link"));
      if (change === "deleted" || change === "symlink") rmSync(path);
      if (change === "symlink") symlinkSync(other, path);
      const before = readdirSync(root);
      expect(fix(root, "--apply", previewId).status).toBe("error");
      expect(readdirSync(root)).toEqual(before);
      if (change !== "deleted")
        expect(readFileSync(path, "utf8")).toBe(
          change === "modified" ? `${source}// edited` : source,
        );
      expect(readFileSync(other, "utf8")).toBe(source);
    },
  );

  it("refuses ambiguous app selection and multiple approvals", () => {
    const { previewId } = fix(root).data;
    expect(fix(root, "--apply", "private-value", "--apply", previewId).status).toBe("error");
    expect(fix(root, "--cwd", root, "--apply", previewId).status).toBe("error");
    expect(existsSync(join(root, file))).toBe(false);
  });

  it("rechecks the proposal after staging and preserves an intervening edit", async () => {
    const path = join(root, file);
    writeFileSync(path, source);
    const { previewId } = fix(root).data;
    const before = readdirSync(root);
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(fchmodSync).mockImplementationOnce((fd, mode) => {
      fs.fchmodSync(fd, mode);
      writeFileSync(path, "export default { output: 'export' };");
    });
    expect(fix(root, "--apply", previewId).errors[0].code).toBe("FIX_APPLY_FAILED");
    expect(readFileSync(path, "utf8")).toBe("export default { output: 'export' };");
    expect(readdirSync(root)).toEqual(before);
  });

  it("refuses a linked app directory and linked app metadata", () => {
    const app = member("apps/web");
    const { previewId } = fix(app).data;
    const alias = join(root, "alias");
    symlinkSync(join(root, "apps"), alias, "dir");
    expect(fix(join(alias, "web")).status).toBe("error");
    rmSync(join(app, "package.json"));
    symlinkSync(join(root, "package.json"), join(app, "package.json"));
    expect(fix(app, "--apply", previewId).errors[0].code).toBe("FIX_INPUT_INVALID");
    expect(existsSync(join(app, file))).toBe(false);
  });

  it("gives manual guidance without executing or printing dynamic code", () => {
    const marker = join(root, "executed");
    writeFileSync(
      join(root, file),
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)},'private-value'); export default wrapper({});`,
    );
    const { data } = fix(root);
    expect(data.action).toBe("manual");
    expect(data.next).toContain("manually");
    expect(data.previewId).toBeUndefined();
    expect(data.diff).toBeUndefined();
    expect(cli(root).out).toContain("manual");
    expect(cli(root, "--apply", "private-value").code).toBe(1);
    expect(existsSync(marker)).toBe(false);
  });

  it("leaves the old file intact and cleans up the staged file on a failed replacement", () => {
    const path = join(root, file);
    writeFileSync(path, source);
    const { previewId } = fix(root).data;
    const before = readdirSync(root);
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw Error("private-value");
    });
    expect(fix(root, "--apply", previewId).errors[0].code).toBe("FIX_APPLY_FAILED");
    expect(readFileSync(path, "utf8")).toBe(source);
    expect(readdirSync(root)).toEqual(before);
  });
});

describe("statically identifiable plugin inputs (#263)", () => {
  const imports = [
    'import type { NextConfig } from "next";',
    'import { createMDX as make } from "fumadocs-mdx/next";',
    'import { withBotId } from "botid/next/config";',
  ].join("\n");
  const list =
    "const plugins: ((config: NextConfig) => NextConfig)[] = [make(), /* order */ withBotId];";
  const reduce = "export default plugins.reduce((config, plugin) => plugin(config), base);";

  it("handles a direct MDX factory with an inline config", () => {
    const path = join(root, "next.config.ts");
    const text = `${imports}\nexport default make()({\n  reactStrictMode: true,\n});\n`;
    writeFileSync(path, text);
    const { previewId } = fix(root).data;
    expect(fix(root, "--apply", previewId).data.action).toBe("applied");
    expect(readFileSync(path, "utf8")).toBe(
      text.replace("make()({", 'make()({\n  output: "standalone",'),
    );
    expect(fix(root).data.action).toBe("unchanged");
  });

  it("edits only the Stripe-style base object, preserving plugins and comments", () => {
    const path = join(root, "next.config.ts");
    const start = "const base: NextConfig = {";
    const text = [
      imports,
      start,
      "  // keep this comment",
      '  images: { contentSecurityPolicy: "private-value" },',
      "};",
      list,
      reduce,
    ].join("\n");
    writeFileSync(path, text);
    const { previewId, diff } = fix(root).data;
    expect(diff).toContain('@@ -4,0 +5,1 @@\n+  output: "standalone",');
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(fix(root, "--apply", previewId).data.action).toBe("applied");
    expect(readFileSync(path, "utf8")).toBe(
      text.replace(start, `${start}\n  output: "standalone",`),
    );
    expect(fix(root).data.action).toBe("unchanged");
  });

  it("keeps Chatbot routing branches and traces from a nested member without evaluating code", () => {
    const app = member("apps/web");
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: [apps/*]\n");
    const path = join(app, file);
    const marker = join(app, "executed");
    const text = `import { withBotId as bot } from "botid/next/config";
import fs from "node:fs";
const basePath = fs.writeFileSync(${JSON.stringify(marker)}, "private-value");
const nextConfig = {
  ...(basePath ? { basePath, assetPrefix: "/assets", redirects: async () => [] } : {}),
  reactStrictMode: true,
};
export default bot(nextConfig);`;
    writeFileSync(path, text);
    const { previewId, diff } = fix(app).data;
    expect(diff).toContain("outputFileTracingRoot");
    expect(diff).toContain('output: "standalone"');
    expect(fix(app, "--apply", previewId).data.action).toBe("applied");
    const written = readFileSync(path, "utf8");
    expect(written).toContain(text.slice(text.indexOf("  ...")));
    expect(fix(app).data.action).toBe("unchanged");
    expect(existsSync(marker)).toBe(false);
  });

  it.each([
    "export default withBotId({ ...other });",
    "export default withBotId({ ...(flag ? { output: 'export' } : {}) });",
    "export default withBotId({ ...(flag ? {} : { ...other }) });",
    "export default withBotId({ [key]: true });",
    "export default withBotId({ output: 'export' });",
    "export default withBotId({ distDir: 'elsewhere' });",
    "export default withBotId(base, {});",
    "const alias = base; export default withBotId(base);",
    "export default make(options)(base);",
    "export default custom(base);",
    `const plugins = [make(), unknown]; ${reduce}`,
    `${list} const alias = plugins; ${reduce}`,
    `${list} export default plugins.reduce((c, p) => p({ ...c }), base);`,
    `${list} export default plugins.reduce(async (c, p) => p(c), base);`,
    `${list} export default plugins.reduce((c, p) => c(p), base);`,
    'import { withBotId as other } from "./plugin"; export default other(base);',
  ])("keeps ambiguous or conflicting wrappers manual: %s", (code) => {
    const path = join(root, "next.config.ts");
    const text = `${imports}\nconst base = { env: { KEY: "private-value" } };\n${code}`;
    writeFileSync(path, text);
    const { data } = fix(root);
    expect(data.action).toBe("manual");
    expect(data.previewId).toBeUndefined();
    expect(fix(root, "--apply", "stale").status).toBe("error");
    expect(readFileSync(path, "utf8")).toBe(text);
  });
});
