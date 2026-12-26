import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runInit } from "../src/commands/init.js";
import { runPlan } from "../src/commands/plan.js";
import { readManifestFile, writeManifestFile } from "../src/manifest/document.js";

const projects: string[] = [];
afterEach(() => {
  for (const dir of projects.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const dependencies = { next: "16.5.0" };
function lock(request = dependencies.next, version = request) {
  return JSON.stringify({
    lockfileVersion: 3,
    packages: { "": { dependencies: { next: request } }, "node_modules/next": { version } },
  });
}
function repo(pkg = {}, files: Record<string, string> = { "package-lock.json": lock() }) {
  const cwd = mkdtempSync(join(tmpdir(), "epsylon-install-"));
  projects.push(cwd);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "demo", dependencies, ...pkg }));
  for (const [file, text] of Object.entries(files)) writeFileSync(join(cwd, file), text);
  return cwd;
}
function run(cwd: string, command: "init" | "update" | "plan", json = false, code = 0) {
  let out = "",
    err = "";
  const io = {
    writeOut: (s: string) => {
      out += s;
    },
    writeErr: (s: string) => {
      err += s;
    },
  };
  const options = { cwd, json, update: command === "update" };
  expect((command === "plan" ? runPlan : runInit)(options, io), err).toBe(code);
  if (json) expect(err).toBe("");
  return { out, err, data: json ? JSON.parse(out).data : undefined };
}
const generated = (cwd: string, file: string) => readFileSync(join(cwd, ".epsylon", file), "utf8");

describe("Vercel command overrides (#209)", () => {
  it.each([["buildCommand"], ["installCommand"], ["installCommand", "buildCommand"]])(
    "reports only safe command names for %s (case %#)",
    (...fields: string[]) => {
      const cwd = repo();
      const marker = join(cwd, "executed");
      const config = Object.fromEntries(
        fields.map((field) => [field, `echo secret-literal > ${marker}`]),
      );
      writeFileSync(
        join(cwd, "vercel.json"),
        JSON.stringify({
          ...config,
          crons: [{ path: "/api/tick", schedule: "0 1 * * *" }],
          redirects: [{ source: "/old", destination: "/new", permanent: true }],
        }),
      );
      const expected = fields.map((field) => ({
        field,
        imageCommand: field === "buildCommand" ? "npm run build" : "npm ci",
      }));
      for (const result of [
        run(cwd, "init"),
        run(cwd, "update", true),
        run(cwd, "plan"),
        run(cwd, "plan", true),
      ]) {
        if (result.data) expect(result.data.vercelCommands).toEqual(expected);
        for (const { field, imageCommand } of expected) {
          expect(result.err + result.out).toContain(field);
          expect(result.err + result.out).toContain(imageCommand);
        }
        expect(result.err + result.out).not.toContain("secret-literal");
      }
      const guide = generated(cwd, "MIGRATION.md");
      for (const { field, imageCommand } of expected) {
        expect(guide).toContain(field);
        expect(guide).toContain(imageCommand);
        expect(generated(cwd, "Dockerfile")).toContain(`RUN ${imageCommand}`);
      }
      expect(guide).toContain("Move required build steps");
      const manifest = readFileSync(join(cwd, "epsylon.yaml"), "utf8");
      expect(manifest).toContain("/api/tick");
      expect(manifest).not.toContain("secret-literal");
      expect(generated(cwd, "vercel-routing.mjs")).toContain("/old");
      for (const file of readdirSync(join(cwd, ".epsylon")))
        expect(generated(cwd, file)).not.toContain("secret-literal");
      expect(existsSync(marker)).toBe(false);
    },
  );

  it.each([
    "{}",
    '{"buildCommand":null,"installCommand":"  "}',
    '{"installCommand":false,"buildCommand":[]}',
    '{"buildCommand":"secret-literal"',
    "[]",
  ])("handles missing, empty and invalid values in %s", (text) => {
    const cwd = repo();
    writeFileSync(join(cwd, "vercel.json"), text);
    const init = run(cwd, "init", true);
    expect(init.data.vercelCommands).toBeUndefined();
    const human = run(cwd, "plan");
    expect(generated(cwd, "MIGRATION.md")).not.toContain("Review Vercel commands");
    expect(init.out + human.err).not.toContain("secret-literal");
    if (text === "[]" || text.includes("secret-literal")) {
      expect(init.data.warnings.join(" ")).toContain("Cannot read vercel.json");
      expect(human.err).toContain("Cannot read vercel.json");
    } else expect(human.err).toBe("");
  });

  it("uses the current app configuration and root pnpm install for a workspace (#210)", () => {
    const root = mkdtempSync(join(tmpdir(), "epsylon-install-"));
    projects.push(root);
    cpSync(join(import.meta.dirname, "e2e/pnpm-turbo"), root, { recursive: true });
    const cwd = join(root, "apps/web");
    writeFileSync(join(root, "vercel.json"), '{"installCommand":"ignore"}');
    writeFileSync(join(cwd, "package-lock.json"), "{}");
    const init = run(cwd, "init", true);
    expect(init.data.warnings).toBeUndefined();
    expect(init.data.toolchain).toMatchObject({
      manager: "pnpm",
      version: "10.33.0",
      versionSource: "packageManager",
      root: "workspace root",
      lockfile: "pnpm-lock.yaml",
      otherLockfiles: [],
      ambiguous: false,
    });
    writeFileSync(join(cwd, "vercel.json"), '{"buildCommand":"ignored"}');
    const build = "pnpm --filter '{./apps/web}...' run build";
    const plan = run(cwd, "plan", true);
    expect(plan.data.vercelCommands).toEqual([{ field: "buildCommand", imageCommand: build }]);
    expect(generated(cwd, "Dockerfile")).toContain(`RUN ${build}`);
    expect(generated(cwd, "MIGRATION.md")).toContain(build);
    const human = run(cwd, "plan");
    expect(human.out).toContain("workspace root");
    expect(human.out).toContain("pnpm-lock.yaml");
    expect(human.err).toContain(build);
    expect(human.err).not.toContain("installCommand");
  });
});

describe("lockfile diagnostics (#210)", () => {
  it("distinguishes ambiguous lockfiles from a stale npm resolution without weakening npm ci", () => {
    const cwd = repo({}, { "package-lock.json": lock(), "bun.lock": "{}" });
    const init = run(cwd, "init", true);
    expect(init.data.toolchain).toMatchObject({
      manager: "npm",
      versionSource: "image default",
      lockfile: "package-lock.json",
      otherLockfiles: ["bun.lock"],
      ambiguous: true,
      metadata: { status: "matching" },
    });
    expect(init.data.warnings.join(" ")).not.toMatch(/stale/i);
    const stale = lock("16.4.6");
    writeFileSync(join(cwd, "package-lock.json"), stale);
    const human = run(cwd, "update");
    expect(human.err).toContain("Ambiguous lockfiles");
    expect(human.err).toContain("Stale package-lock.json");
    expect(human.err).toContain("next requested 16.5.0, locked 16.4.6");
    expect(human.err).toContain("npm ci --dry-run --ignore-scripts");
    expect(human.err).toContain("npm install --package-lock-only");
    const plan = run(cwd, "plan", true);
    expect(plan.data.toolchain.metadata).toMatchObject({ status: "stale", dependencies: ["next"] });
    expect(generated(cwd, "Dockerfile")).toContain("RUN npm ci\n");
    expect(readFileSync(join(cwd, "package-lock.json"), "utf8")).toBe(stale);
    expect(readFileSync(join(cwd, "bun.lock"), "utf8")).toBe("{}");
  });

  it("reports a stale npm lock independently, including when migrations block plan", () => {
    const cwd = repo(
      { scripts: { build: "prisma migrate deploy && next build" } },
      { "package-lock.json": lock("16.4.6") },
    );
    const init = run(cwd, "init");
    expect(init.err).toContain("Stale package-lock.json");
    expect(init.err).not.toContain("Ambiguous");
    const plan = run(cwd, "plan", true, 1);
    expect(plan.data.toolchain).toMatchObject({ ambiguous: false, metadata: { status: "stale" } });
    expect(plan.data.migrationRisks).toHaveLength(1);
    expect(existsSync(join(cwd, ".epsylon"))).toBe(false);
  });

  it("distinguishes changed requests from confirmed resolution failures without printing specs", () => {
    const cwd = repo(
      { devDependencies: { demo: "https://secret-literal@example.com/pkg.tgz" } },
      {
        "package-lock.json": JSON.stringify({
          packages: {
            "": { dependencies: { next: "^16.4.6" } },
            "node_modules/next": { version: "16.5.0" },
            "node_modules/demo": { version: "1.0.0" },
          },
        }),
      },
    );
    const init = run(cwd, "init", true);
    expect(init.data.toolchain.metadata).toMatchObject({
      status: "metadata-mismatch",
      dependencies: ["demo", "next"],
    });
    expect(init.out).not.toContain("secret-literal");
    expect(run(cwd, "plan").err).not.toMatch(/stale|secret-literal/i);
  });

  it("explains a conflicting manager declaration and honors a later matching Bun lock", () => {
    const cwd = repo({ packageManager: "bun@1.3.5" });
    expect(run(cwd, "init").err).toContain("declares bun");
    expect(run(cwd, "plan", true).data.toolchain).toMatchObject({
      declaredManager: "bun",
      manager: "npm",
      lockfile: "package-lock.json",
    });
    writeFileSync(join(cwd, "bun.lock"), "{}");
    const update = run(cwd, "update", true);
    expect(update.data.toolchain).toMatchObject({
      manager: "bun",
      version: "1.3.5",
      versionSource: "packageManager",
      lockfile: "bun.lock",
      ambiguous: false,
      otherLockfiles: ["package-lock.json"],
      check: expect.stringContaining("bun install --frozen-lockfile"),
      repair: expect.stringContaining("bun install --lockfile-only"),
    });
    expect(run(cwd, "plan").err).not.toContain("Ambiguous");
  });

  it("reports a consistent install quietly, including version sources and manual overrides", () => {
    const cwd = repo({ engines: { npm: "11.6.2" } });
    const init = run(cwd, "init");
    expect(init.err).toBe("");
    expect(init.out).toContain("npm 11.6.2");
    expect(init.out).toContain("engines.npm");
    expect(init.out).toContain("package-lock.json");
    expect(run(cwd, "plan", true).data.toolchain).toMatchObject({
      versionSource: "engines.npm",
      metadata: { status: "matching" },
      otherLockfiles: [],
    });
    const path = join(cwd, "epsylon.yaml");
    const manifest = readManifestFile(path);
    manifest.stack.packageManagerVersion = "11.6.3";
    writeManifestFile(path, manifest);
    expect(run(cwd, "plan", true).data.toolchain.versionSource).toBe("epsylon.yaml");
  });

  it("reports a changed packageManager pin even before the next init --update", () => {
    const cwd = repo({ packageManager: "npm@11.6.1" });
    run(cwd, "init");
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({ dependencies, packageManager: "npm@11.6.2" }),
    );
    expect(run(cwd, "plan").err).toContain(
      "packageManager pins npm@11.6.2. The image uses 11.6.1.",
    );
    expect(run(cwd, "update", true).data.toolchain.version).toBe("11.6.2");
  });

  it("recognizes missing required packages even when the root requests match", () => {
    const cwd = repo(
      {},
      {
        "package-lock.json": JSON.stringify({
          lockfileVersion: 3,
          packages: { "": { dependencies } },
        }),
      },
    );
    expect(run(cwd, "init", true).data.toolchain.metadata).toMatchObject({
      status: "stale",
      dependencies: ["next"],
    });
  });

  it("keeps an unreadable lockfile distinct from a stale one", () => {
    const cwd = repo({}, { "package-lock.json": "{secret-literal" });
    const init = run(cwd, "init", true);
    expect(init.data.toolchain.metadata.status).toBe("unreadable");
    expect(init.out).not.toContain("secret-literal");
    expect(run(cwd, "plan").err).toContain("Cannot read package-lock.json");
  });

  it("uses the lockfile format for pnpm and gives a frozen check for a missing Yarn lock", () => {
    const pnpm = repo({}, { "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
    expect(run(pnpm, "init", true).data.toolchain).toMatchObject({
      versionSource: "pnpm-lock.yaml",
      version: "10",
    });
    const yarn = repo({ packageManager: "yarn@1.22.22" }, {});
    expect(run(yarn, "init").err).toContain("Missing yarn lockfile");
    expect(run(yarn, "plan", true).data.toolchain).toMatchObject({
      lockfile: null,
      check: "yarn install --frozen-lockfile",
      repair: "yarn install",
    });
  });

  it("checks the npm shrinkwrap actually copied into the image", () => {
    const cwd = repo({}, { "npm-shrinkwrap.json": lock() });
    const init = run(cwd, "init", true);
    expect(init.data.toolchain.lockfile).toBe("npm-shrinkwrap.json");
    expect(run(cwd, "plan").err).toBe("");
    expect(generated(cwd, "Dockerfile")).toContain(
      "COPY npm-shrinkwrap.json ./npm-shrinkwrap.json",
    );
    expect(generated(cwd, "Dockerfile")).not.toContain("package-lock.json");
  });
});
