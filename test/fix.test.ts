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
import { runInit } from "../src/commands/init.js";
import { runPlan } from "../src/commands/plan.js";
import { generateCompose } from "../src/generators/docker.js";
import { prepareBuild } from "../src/local/plan.js";
import { readManifestFile } from "../src/manifest/document.js";
import { buildProgram } from "../src/program.js";
import { collectEnvValues } from "../src/targets/inputs.js";
import { checkMigrationPlan } from "../src/targets/migrations.js";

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

describe("reviewed migration hooks (#265)", () => {
  const pkgFile = () => join(root, "package.json");
  const yaml = () => join(root, "epsylon.yaml");
  const sql = () => join(root, "prisma/migrations/001/migration.sql");
  const preview = (...args: string[]) => fix(root, "--migrations", ...args);
  const scripts = () => JSON.parse(readFileSync(pkgFile(), "utf8")).scripts;
  function project(commands: Record<string, string>, tool = "prisma") {
    writeFileSync(
      pkgFile(),
      JSON.stringify({
        name: "shop",
        description: "private-value",
        dependencies: { next: "16", pg: "8", [tool === "prisma" ? "prisma" : "drizzle-kit"]: "6" },
        scripts: { ...commands, other: "echo private-value" },
      }),
    );
    if (tool === "prisma") {
      mkdirSync(join(root, "prisma/migrations/001"), { recursive: true });
      writeFileSync(sql(), "SELECT 1; -- private-value");
      writeFileSync(
        join(root, "prisma/schema.prisma"),
        'datasource db { provider = "postgresql" url = env("DATABASE_URL") }',
      );
    }
    const io = { writeOut: () => {}, writeErr: () => {} };
    buildProgram(io).parse(["init", "--cwd", root], { from: "user" });
    expect(process.exitCode).toBe(0);
  }
  function apply() {
    const { data } = preview();
    expect(data.action).toBe("preview");
    expect(data.next).toContain(`fix --migrations --apply ${data.previewId}`);
    expect(cli(root, "--migrations").out).toContain(data.diff);
    expect(preview("--apply", data.previewId).data.action).toBe("applied");
    expect(preview().data.action).toBe("unchanged");
    expect(preview("--apply", data.previewId).status).toBe("error");
    return data;
  }
  it("keeps local checks, generation and the actual build, leaving delegated scripts intact", () => {
    project({
      build: "npm run check && pnpm run db:migrate && prisma generate && next build",
      check: "tsc --noEmit",
      "db:migrate": "npm run deploy",
      deploy: "prisma migrate deploy",
    });
    chmodSync(pkgFile(), 0o640);
    const original = readFileSync(pkgFile(), "utf8");
    const manifest = readFileSync(yaml(), "utf8");
    const id = preview().data.previewId;
    expect(fix(root, "--apply", id).status).toBe("error");
    expect(readFileSync(pkgFile(), "utf8")).toBe(original);
    const data = apply();
    expect(data.reason).toContain("scripts.build -> scripts.db:migrate -> scripts.deploy");
    expect(data.reason).toContain("tsc --noEmit && prisma generate && next build");
    expect(readFileSync(pkgFile(), "utf8")).toBe(original.replace("pnpm run db:migrate && ", ""));
    expect(statSync(pkgFile()).mode & 0o777).toBe(0o640);
    expect(readFileSync(yaml(), "utf8")).toBe(manifest);
    expect(readFileSync(sql(), "utf8")).toBe("SELECT 1; -- private-value");
  });
  it("moves Spliit's custom generation into the builder and shows both changes", () => {
    project({ postinstall: "prisma migrate deploy && prisma generate", build: "next build" });
    writeFileSync(
      join(root, "prisma/schema.prisma"),
      'generator client { provider = "prisma-client" output = "../src/generated" }\ndatasource db { provider = "postgresql" }',
    );
    writeFileSync(
      join(root, "prisma.config.ts"),
      `import path from 'node:path'
import {defineConfig} from "prisma/config"
export default defineConfig({schema:path.join('prisma','schema.prisma'),migrations:{path:path.join('prisma','migrations')},datasource:{url:process.env.DATABASE_URL ?? ''}})`,
    );
    const data = apply();
    expect(data.diff).toContain(
      '@@ scripts.postinstall @@\n-"prisma migrate deploy && prisma generate"',
    );
    expect(data.diff).toContain('+"prisma generate && next build"');
    expect(scripts()).toEqual({
      build: "prisma generate && next build",
      other: "echo private-value",
    });
  });
  it.each(["prisma migrate deploy", "prisma migrate deploy && prisma generate"])(
    "keeps standard generation in postinstall when present (%s)",
    (postinstall) => {
      project({ build: "next build", postinstall });
      apply();
      expect(scripts().postinstall).toBe(
        postinstall.includes("generate") ? "prisma generate" : undefined,
      );
      expect(scripts().build).toBe("next build");
    },
  );
  it("keeps a frozen npm mismatch visible after approving a supported migration split", () => {
    writeFileSync(
      join(root, "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { dependencies: { next: "15", pg: "8", prisma: "6" } },
          "node_modules/next": { version: "15.0.0" },
          "node_modules/pg": { version: "8.0.0" },
          "node_modules/prisma": { version: "6.0.0" },
        },
      }),
    );
    writeFileSync(join(root, "bun.lock"), "private-value");
    project({ build: "prisma migrate deploy && next build" });
    const proposal = preview().data;
    expect(proposal.action).toBe("preview");
    const result = preview("--apply", proposal.previewId).data;
    expect(result.action).toBe("applied");
    expect(scripts().build).toBe("next build");
    for (const data of [result, preview().data]) {
      expect(data.next).toContain("fix --lockfile");
      expect(data.installWarnings.join(" ")).toMatch(
        /next requested 16, locked 15.0.0.*npm ci.*--allow-network/,
      );
    }
    const repair = fix(root, "--lockfile").data;
    expect(repair.action).toBe("manual");
    expect(repair.previewId).toBeUndefined();
    expect(repair.reason).toContain("configured work");
    expect(cli(root, "--lockfile").out).toContain("next requested 16, locked 15.0.0");
    expect(readFileSync(join(root, "bun.lock"), "utf8")).toBe("private-value");
  });
  it("checks the ixartz journal and leaves dotenv and the named scripts available locally", () => {
    project(
      {
        build: "run-s db:migrate build:next",
        "db:migrate": "dotenv -c -- drizzle-kit migrate",
        "build:next": "next build",
      },
      "drizzle",
    );
    const cfg = join(root, "drizzle.config.ts");
    const config = `import {defineConfig} from "drizzle-kit"
export default defineConfig({out:'./migrations',dialect:'postgresql',dbCredentials:{url:process.env.DATABASE_URL ?? ''}})`;
    writeFileSync(cfg, config);
    mkdirSync(join(root, "migrations/meta"), { recursive: true });
    const history = join(root, "migrations/001.sql");
    writeFileSync(history, "SELECT 1;");
    expect(preview().data.action).toBe("manual");
    const journal = join(root, "migrations/meta/_journal.json");
    writeFileSync(
      journal,
      JSON.stringify({ dialect: "postgresql", entries: [{ idx: 0, tag: "002" }] }),
    );
    expect(preview().data.action).toBe("manual");
    writeFileSync(
      journal,
      JSON.stringify({ dialect: "postgresql", entries: [{ idx: 0, tag: "001" }] }),
    );
    for (const other of ["out: dynamic", "...other", "out:'../migrations'"]) {
      writeFileSync(cfg, config.replace("out:'./migrations'", other));
      expect(preview().data.action).toBe("manual");
    }
    writeFileSync(cfg, config);
    const data = apply();
    expect(data.reason).toContain("drizzle-kit migrate");
    expect(scripts()).toMatchObject({
      build: "run-s build:next",
      "build:next": "next build",
      "db:migrate": "dotenv -c -- drizzle-kit migrate",
    });
  });
  it.each([
    ["Chatbot", "tsx lib/db/migrate && next build", "lib/db/migrate.ts"],
    ["Umami", "npm-run-all check:db build:app", "scripts/check-db.js"],
  ])("rejects conditional %s wrappers without running them", (_, build, file) => {
    const target = join(root, file);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(
      target,
      `if(!process.env.DATABASE_URL)process.exit(0);migrate(db);throw Error('private-value');`,
    );
    project({ build, "check:db": "node scripts/check-db.js", "build:app": "next build" });
    expect(preview().data).toMatchObject({
      action: "manual",
      reason: expect.stringContaining("conditional"),
    });
  });
  it.each([
    "prisma generate && prisma db push && next build",
    "prisma migrate reset && next build",
    "drizzle-kit push && next build",
    "npm run db:migrate && next build",
    "tsx migrate.ts && next build",
    "prisma migrate deploy --schema other && next build",
    "prisma migrate deploy || next build",
    "prisma migrate deploy && echo private-value && next build",
    "prisma migrate deploy && prisma migrate deploy && next build",
    "prisma migrate deploy && npm run build",
  ])("blocks unsafe or unresolved steps including BoxyHQ (%s)", (build) => {
    project({ build });
    const { data } = preview();
    expect(data.action).toBe("manual");
    expect(data.previewId).toBeUndefined();
    if (build.includes("prisma db push")) {
      expect(data.reason).toMatch(/scripts.build.*prisma db push.*versioned SQL history/);
      expect(cli(root, "--migrations").out).toContain("Keep the build blocked");
      expect(data.diff).toBeUndefined();
    }
    expect(scripts().build).toBe(build);
  });
  it("fails closed on duplicate JSON keys without exposing unrelated values", () => {
    project({ build: "prisma migrate deploy && next build" });
    const text = readFileSync(pkgFile(), "utf8").replace(
      '"build":',
      '"build":"private-value","build":',
    );
    writeFileSync(pkgFile(), text);
    expect(preview().errors[0].code).toBe("FIX_INPUT_INVALID");
    expect(readFileSync(pkgFile(), "utf8")).toBe(text);
  });

  it("requires a saved job and refuses an ambiguous Postgres datasource", () => {
    project({ build: "prisma migrate deploy && next build" });
    const original = readFileSync(pkgFile(), "utf8");
    const path = join(root, "prisma/schema.prisma");
    const schema = readFileSync(path, "utf8");
    for (const data of [
      schema.replace("postgresql", "mysql"),
      schema.replace("DATABASE_URL", "OTHER_DATABASE_URL"),
      schema.replace("}", 'directUrl = env("OTHER_DATABASE_URL") }'),
      schema.repeat(2),
    ]) {
      writeFileSync(path, data);
      expect(preview().data.action).toBe("manual");
    }
    writeFileSync(path, schema);
    rmSync(yaml());
    expect(preview().data.reason).toContain("epsylon init");
    expect(readFileSync(pkgFile(), "utf8")).toBe(original);
  });

  it("reviews a direct Drizzle step and rejects broken journals and unprovided URLs", () => {
    project({ build: "drizzle-kit migrate && next build" }, "drizzle");
    mkdirSync(join(root, "drizzle/meta"), { recursive: true });
    const cfg = join(root, "drizzle.config.ts");
    const config = `import {defineConfig} from "drizzle-kit"
export default defineConfig({dialect:"postgresql",dbCredentials:{url:process.env.DATABASE_URL}})`;
    const journal = join(root, "drizzle/meta/_journal.json");
    writeFileSync(cfg, config);
    writeFileSync(journal, "{private-value");
    expect(preview().data.action).toBe("manual");
    writeFileSync(
      journal,
      JSON.stringify({ dialect: "postgresql", entries: [{ idx: 0, tag: "001" }] }),
    );
    writeFileSync(join(root, "drizzle/001.sql"), "SELECT 1");
    for (const source of [
      config.replace("DATABASE_URL", "OTHER_URL"),
      config.replace("export default", "const process = other; export default"),
    ]) {
      writeFileSync(cfg, source);
      expect(preview().data.action).toBe("manual");
    }
    writeFileSync(cfg, config);
    expect(apply().reason).toContain("1 SQL file in drizzle");
    expect(scripts().build).toBe("next build");
  });

  it("refuses a shared migration reachable from a second hook", () => {
    project({
      build: "npm run migrate && next build",
      migrate: "prisma migrate deploy",
      postbuild: "npm run migrate",
    });
    expect(preview().data.action).toBe("manual");
  });

  it("refuses to detach lifecycle checks or a second database hook", () => {
    project({
      build: "npm run migrate && next build",
      migrate: "prisma migrate deploy",
      premigrate: "tsc --noEmit",
    });
    expect(preview().data.action).toBe("manual");
    const pkg = JSON.parse(readFileSync(pkgFile(), "utf8"));
    pkg.scripts.postinstall = "prisma migrate deploy";
    writeFileSync(pkgFile(), JSON.stringify(pkg));
    expect(preview().data.action).toBe("manual");
  });
  it("binds approvals to SQL, the manifest and configuration, and requires complete history", () => {
    project({ build: "prisma migrate deploy && next build" });
    const original = readFileSync(pkgFile(), "utf8");
    for (const path of [sql(), yaml(), join(root, "prisma/schema.prisma")]) {
      const id = preview().data.previewId;
      writeFileSync(path, `${readFileSync(path, "utf8")}\n`);
      expect(preview("--apply", id).errors[0].code).toBe("FIX_PREVIEW_MISMATCH");
    }
    rmSync(sql());
    expect(preview().data.action).toBe("manual");
    symlinkSync(pkgFile(), sql());
    expect(preview().status).toBe("error");
    expect(readFileSync(pkgFile(), "utf8")).toBe(original);
  });
  it.each(["null", "drizzle", '["node", "other.js"]', ""])(
    "preserves operator choice %s",
    (choice) => {
      project({ build: "prisma migrate deploy && next build" });
      const text = readFileSync(yaml(), "utf8").replace(
        "migrations: prisma",
        choice ? `migrations: ${choice}` : "",
      );
      writeFileSync(yaml(), text);
      expect(preview().data.action).toBe("manual");
      expect(readFileSync(yaml(), "utf8")).toBe(text);
      expect(scripts().build).toBe("prisma migrate deploy && next build");
    },
  );
});

const io = { writeOut: () => {}, writeErr: () => {} };
describe("reviewed private inputs (#285)", () => {
  const yaml = () => join(root, "epsylon.yaml");
  const source = () => join(root, "env.ts");
  const select = (...args: string[]) => fix(root, "--build-input", "CMS_TOKEN", ...args);
  function setup() {
    writeFileSync(join(root, "package-lock.json"), "{}");
    writeFileSync(
      source(),
      `const schema=z.object({
      CMS_TOKEN:z.string().min(8),
      OTHER_TOKEN:z.string(),
      OPTIONAL:z.string().optional(),
      NEXT_PUBLIC_SITE:z.string().url(),
      MAYBE:z.preprocess(fn,z.string().optional()),
    }).superRefine(check)
    export const env = schema.parse(process.env);
    if(process.env.FEATURE) use(process.env.CONDITIONAL);
    throw Error("private-value")`,
    );
    writeFileSync(
      join(root, ".env.example"),
      "CMS_TOKEN=private-value\nNEXT_PUBLIC_SITE=\nUNKNOWN=private-value\nMAYBE=\n",
    );
    mkdirSync(join(root, "app/api/status"), { recursive: true });
    writeFileSync(
      join(root, "app/api/status/route.ts"),
      "export async function POST(){return new Response(process.env.RUNTIME)}",
    );
    expect(runInit({ cwd: root }, io)).toBe(0);
    const text = readFileSync(yaml(), "utf8")
      .replace("name: CMS_TOKEN", "name: CMS_TOKEN # private-value")
      .replaceAll("\n", "\r\n");
    writeFileSync(yaml(), text);
    return text;
  }

  it("binds a one-line secret mount change to one selected input and preserves runtime access", () => {
    const text = setup();
    vi.stubEnv("CMS_TOKEN", "private-value");
    try {
      const rows = fix(root, "--build-inputs").data.environmentInputs;
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "CMS_TOKEN",
            decision: "approval-required",
            proposedDelivery: "build-secret",
          }),
          expect.objectContaining({
            name: "NEXT_PUBLIC_SITE",
            decision: "keep",
            proposedDelivery: "public-build-argument",
          }),
          expect.objectContaining({ name: "RUNTIME", phase: "runtime-only", decision: "keep" }),
        ]),
      );
      expect(cli(root, "--build-inputs").out).toContain("env.ts:2 environment schema");
      const { data } = select();
      expect(data.action).toBe("preview");
      expect(data.diff.split("\n").slice(3)).toEqual(["+      build: true", ""]);
      expect(data.next).toContain("fix --build-input CMS_TOKEN --apply ");
      expect(readFileSync(yaml(), "utf8")).toBe(text);
      expect(fix(root, "--build-input", "OTHER_TOKEN", "--apply", data.previewId).status).toBe(
        "error",
      );
      expect(select("--apply", data.previewId).data.action).toBe("applied");
      const expected = text.replace(
        "CMS_TOKEN # private-value\r\n",
        "CMS_TOKEN # private-value\r\n      build: true\r\n",
      );
      expect(readFileSync(yaml(), "utf8")).toBe(expected);
      expect(select("--apply", data.previewId).status).toBe("error");
      expect(select().data.action).toBe("unchanged");
      expect(readFileSync(yaml(), "utf8")).toBe(expected);
      const manifest = readManifestFile(yaml());
      expect(() => checkMigrationPlan(root, manifest)).toThrow(/missing or stale/);
      expect(runPlan({ cwd: root }, io)).toBe(0);
      checkMigrationPlan(root, manifest);
      expect(() => prepareBuild(root, false, {})).toThrow(/CMS_TOKEN/);
      const values = Object.fromEntries(
        manifest.environment.variables.map((v) => [v.name, "synthetic"]),
      );
      const plan = prepareBuild(root, true, values);
      expect(plan.secrets).toEqual(["CMS_TOKEN"]);
      expect(plan.runtime.CMS_TOKEN).toBe("synthetic");
      expect(plan.args).not.toContain("CMS_TOKEN");
      expect(() => collectEnvValues(manifest, {}, "Coolify")).toThrow(/CMS_TOKEN/);
      expect(collectEnvValues(manifest, values, "Dokploy")).toContainEqual({
        name: "CMS_TOKEN",
        secret: true,
        value: "synthetic",
      });
      const docker = readFileSync(plan.dockerfile, "utf8");
      expect(docker).toContain("--mount=type=secret,id=CMS_TOKEN,env=CMS_TOKEN,required=true");
      expect(docker).not.toMatch(/private-value|(?:ARG|ENV) CMS_TOKEN|id=OTHER_TOKEN/);
      const compose = generateCompose(manifest);
      expect(compose).toContain("environment: CMS_TOKEN");
      expect(compose).not.toContain("private-value");
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("refuses ambiguous selections, opt-outs, optional, unknown and public names", () => {
    const text = setup();
    for (const args of [
      ["--build-inputs", "--apply", "bad"],
      ["--build-input", "A", "--build-input", "B"],
      ["--build-input", "BAD=X"],
      ["--build-inputs", "--migrations"],
    ])
      expect(fix(root, ...args).errors[0].code).toBe("FIX_INPUT_INVALID");
    for (const name of [
      "UNKNOWN",
      "MAYBE",
      "OPTIONAL",
      "CONDITIONAL",
      "NEXT_PUBLIC_SITE",
      "RUNTIME",
      "PATH",
      "COOLIFY_TOKEN",
      "NONE",
    ])
      expect(fix(root, "--build-input", name).data.previewId).toBeUndefined();
    const opted = text.replace("name: CMS_TOKEN", "name: CMS_TOKEN\r\n      build: false");
    writeFileSync(yaml(), opted);
    expect(select().data.reason).toContain("build: false");
    expect(readFileSync(yaml(), "utf8")).toBe(opted);
  });
  it("leaves validators after an early successful exit for manual review", () => {
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        dependencies: { next: "16" },
        scripts: { build: "node check.js && next build" },
      }),
    );
    writeFileSync(
      join(root, "check.js"),
      `if(process.env.SKIP){process.exit(0)}
      z.object({CMS_TOKEN:z.string()}).parse(process.env);
      checkMissing(["OTHER_TOKEN"]);`,
    );
    expect(runInit({ cwd: root }, io)).toBe(0);
    for (const key of ["CMS_TOKEN", "OTHER_TOKEN"]) {
      const { data } = fix(root, "--build-input", key);
      expect(data.action).toBe("manual");
      expect(data.environmentInputs[0].requirement).toBe("conditional");
    }
  });
  it("rejects stale approvals even when evidence looks the same", () => {
    const text = setup();
    const { previewId } = select().data;
    const original = readFileSync(source(), "utf8");
    writeFileSync(source(), `${original}\n// changed`);
    expect(select("--apply", previewId).errors[0].code).toBe("FIX_PREVIEW_MISMATCH");
    writeFileSync(source(), original);
    writeFileSync(yaml(), `${text}# changed\r\n`);
    expect(select("--apply", previewId).errors[0].code).toBe("FIX_PREVIEW_MISMATCH");
  });
  it.each([false, true])(
    "declares a newly required name using only its name and flags (existing list %s)",
    (existing) => {
      if (existing) writeFileSync(join(root, ".env.example"), "OTHER=private-value");
      expect(runInit({ cwd: root }, io)).toBe(0);
      writeFileSync(source(), 'if (!process.env.CMS_TOKEN) throw Error("private-value")');
      const { data } = select();
      expect(data.diff).toContain('name: "CMS_TOKEN"');
      expect(select("--apply", data.previewId).data.action).toBe("applied");
      expect(readManifestFile(yaml()).environment.variables[0]).toEqual({
        name: "CMS_TOKEN",
        secret: true,
        required: false,
        build: true,
      });
      expect(select().data.action).toBe("unchanged");
    },
  );

  it("includes build dependencies but isolates sibling apps", () => {
    const app = member("apps/web");
    const sibling = member("apps/other");
    const dep = member("packages/lib");
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: ['apps/*','packages/*']");
    writeFileSync(
      join(app, "package.json"),
      JSON.stringify({ name: "web", dependencies: { next: "16", lib: "workspace:*" } }),
    );
    writeFileSync(join(dep, "package.json"), '{"name":"lib"}');
    writeFileSync(join(app, ".env.example"), "DEP_TOKEN=\nOTHER_TOKEN=\n");
    const script = join(dep, "env.ts");
    writeFileSync(script, "if (!process.env.DEP_TOKEN) throw Error()");
    writeFileSync(join(sibling, "env.ts"), "if (!process.env.OTHER_TOKEN) throw Error()");
    expect(runInit({ cwd: app }, io)).toBe(0);
    expect(fix(app, "--build-input", "OTHER_TOKEN").data.action).toBe("manual");
    const { data } = fix(app, "--build-input", "DEP_TOKEN");
    expect(data.action).toBe("preview");
    expect(JSON.stringify(data)).toContain("packages/lib/env.ts");
    writeFileSync(script, "// changed");
    expect(fix(app, "--build-input", "DEP_TOKEN", "--apply", data.previewId).status).toBe("error");
    expect(existsSync(join(root, "epsylon.yaml"))).toBe(false);
  });
});

describe("conditional migration approvals (#287)", () => {
  const yaml = () => join(root, "epsylon.yaml");
  const runner = () => join(root, "lib/db/migrate.ts");
  const manifest = () => readManifestFile(yaml());
  const preview = (...args: string[]) => fix(root, "--migrations", ...args);
  const pkg = () => join(root, "package.json");
  const sql = () => join(root, "lib/db/migrations/0000_initial.sql");
  const script = `import {config} from 'dotenv';
import {drizzle} from 'drizzle-orm/postgres-js';
import {migrate} from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
config({path:'.env.local'});
const runMigrate=async()=>{
 if(!process.env.POSTGRES_URL){ console.log('private-value'); process.exit(0) }
 const connection=postgres(process.env.POSTGRES_URL,{max:1});
 const db=drizzle(connection);
 console.log('start');
 const start=Date.now();
 await migrate(db,{migrationsFolder:'./lib/db/migrations'});
 const end=Date.now();
 console.log('done',end-start,'ms');
 process.exit(0);
};
runMigrate().catch((err)=>{console.error('failure');console.error(err);process.exit(1)});`;
  function setup() {
    mkdirSync(join(root, "lib/db/migrations/meta"), { recursive: true });
    writeFileSync(runner(), script);
    writeFileSync(sql(), "SELECT 1; -- private-value");
    writeFileSync(
      join(root, "lib/db/migrations/meta/_journal.json"),
      JSON.stringify({
        dialect: "postgresql",
        entries: [{ idx: 0, tag: "0000_initial", when: 123 }],
      }),
    );
    writeFileSync(
      pkg(),
      JSON.stringify({
        name: "shop",
        dependencies: { next: "16", postgres: "3", tsx: "4", dotenv: "17", "drizzle-orm": "0.45" },
        scripts: { build: "tsx lib/db/migrate && next build", prepare: "husky", check: "tsc" },
      }),
    );
    expect(runInit({ cwd: root }, io)).toBe(0);
  }
  it("keeps the original predicate and failure handling in a separate job before removing the hook", () => {
    setup();
    const before = readFileSync(pkg(), "utf8");
    const { data } = preview();
    expect(data.file).toBe("epsylon.yaml");
    expect(data.reason).toMatch(/skip.*POSTGRES_URL.*exit.*1/);
    expect(data.reason).toContain('+"next build"');
    expect(data.diff).toContain('migrations: ["./node_modules/.bin/tsx","lib/db/migrate.ts"]');
    expect(preview("--apply", data.previewId).data.action).toBe("applied");
    expect(readFileSync(pkg(), "utf8")).toBe(before);
    expect(runPlan({ cwd: root }, io)).toBe(1);
    expect(preview("--apply", data.previewId).status).toBe("error");
    const second = preview().data;
    expect(second.file).toBe("package.json");
    expect(preview("--apply", second.previewId).data.action).toBe("applied");
    expect(JSON.parse(readFileSync(pkg(), "utf8")).scripts).toEqual({
      build: "next build",
      prepare: "husky",
      check: "tsc",
    });
    expect(readFileSync(runner(), "utf8")).toBe(script);
    expect(preview().data.action).toBe("unchanged");
    expect(runPlan({ cwd: root }, io)).toBe(0);
    checkMigrationPlan(root, manifest());
    const docker = readFileSync(join(root, ".epsylon/Dockerfile"), "utf8");
    expect(docker).toContain('CMD ["./node_modules/.bin/tsx","lib/db/migrate.ts"]');
    expect(docker).not.toMatch(/^RUN .*migrate/m);
    expect(readFileSync(join(root, ".epsylon/docker-compose.migrate.yml"), "utf8")).toMatch(
      /POSTGRES_URL: .*DATABASE_URL:\?/,
    );
  });
  it("rejects stale approvals in either step even when semantics are unchanged", () => {
    setup();
    for (const file of [
      yaml(),
      runner(),
      pkg(),
      sql(),
      join(root, "lib/db/migrations/meta/_journal.json"),
    ]) {
      const old = preview().data.previewId;
      const source = readFileSync(file, "utf8");
      writeFileSync(file, `${source}\n`);
      expect(preview("--apply", old).errors[0].code).toBe("FIX_PREVIEW_MISMATCH");
      writeFileSync(file, source);
    }
    expect(preview("--apply", preview().data.previewId).data.action).toBe("applied");
    const id = preview().data.previewId;
    writeFileSync(runner(), `${script}\n// changed`);
    expect(preview("--apply", id).status).toBe("error");
    expect(readFileSync(pkg(), "utf8")).toContain("tsx lib/db/migrate &&");
  });
  it("blocks unverified branches, side effects, missing history and disabled jobs", () => {
    setup();
    for (const changed of [
      script.replace("exit(1)", "exit(0)"),
      script.replace("!process", "process"),
      script.replace("await migrate", "check(); await migrate"),
      script.replace("'private-value'", "danger()"),
      script.replace("migrations'", "other'"),
    ]) {
      writeFileSync(runner(), changed);
      expect(preview().data.action).toBe("manual");
    }
    writeFileSync(runner(), script);
    const text = readFileSync(yaml(), "utf8");
    for (const choice of ["null", "drizzle", "[custom]"]) {
      writeFileSync(yaml(), text.replace("database:\n", `database:\n  migrations: ${choice}\n`));
      expect(preview().data.action).toBe("manual");
    }
    writeFileSync(yaml(), text);
    rmSync(sql());
    expect(preview().data.reason).toContain("history");
  });
  it("describes both Umami guards and retains generation and validation", () => {
    const source = JSON.stringify({
      dependencies: { next: "16" },
      scripts: {
        build: "npm-run-all build:db check:db build:app",
        "build:db": "prisma generate",
        "check:db": "node scripts/check-db.js",
        "build:app": "next build",
      },
    });
    writeFileSync(pkg(), source);
    mkdirSync(join(root, "scripts"));
    writeFileSync(
      join(root, "scripts/check-db.js"),
      `if(process.env.SKIP_DB_CHECK) process.exit(0);
      checkConnection(); checkDatabaseVersion();
      if(!process.env.SKIP_DB_MIGRATION) execSync("prisma migrate deploy",{env:{DATABASE_URL:process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL}})`,
    );
    const { data } = preview();
    expect(data.action).toBe("manual");
    expect(data.reason).toMatch(
      /SKIP_DB_CHECK.*SKIP_DB_MIGRATION.*DIRECT_DATABASE_URL.*prisma\/migrations/,
    );
    expect(data.previewId).toBeUndefined();
    expect(data.reason).toContain("connection and PostgreSQL version validation");
    expect(data.reason).toContain("skipped migration cannot authorize rollout");
    expect(data.diff).toBeUndefined();
    expect(readFileSync(pkg(), "utf8")).toBe(source);
  });
});
