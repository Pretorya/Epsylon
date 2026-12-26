import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { MANIFEST_MISSING } from "../src/commands/plan.js";
import { generatePlanFiles } from "../src/generators/migration.js";
import { readManifestFile } from "../src/manifest/document.js";
import { buildProgram } from "../src/program.js";

const fixtures = join(import.meta.dirname, "fixtures");

async function run(...args: string[]) {
  let stdout = "";
  let stderr = "";
  const program = buildProgram({
    writeOut: (text) => {
      stdout += text;
    },
    writeErr: (text) => {
      stderr += text;
    },
  }).exitOverride();
  await program.parseAsync(args, { from: "user" });
  return { stdout, stderr, exitCode: process.exitCode };
}

afterEach(() => {
  process.exitCode = undefined;
});

describe("epsylon plan", () => {
  it("lists only Next.js revalidation evidence and clears obsolete ISR warnings (#211)", async () => {
    const cwd = copyFixture("next-isr");
    const path = join(cwd, "epsylon.yaml");
    const guide = () => readFileSync(join(cwd, ".epsylon/MIGRATION.md"), "utf8");
    expect((await run("init", "--cwd", cwd)).exitCode).toBe(0);
    const evidence = ["src/app/page.tsx", "src/lib/feed.ts", "src/pages/articles.tsx"];
    expect(readManifestFile(path).vercel.cache.isrSignals).toEqual(evidence);
    expect((await run("plan", "--cwd", cwd)).exitCode).toBe(0);
    for (const file of evidence) expect(guide()).toContain(file);
    expect(guide()).not.toMatch(/public\/sw\.js|client\.tsx|profile\.tsx/);

    for (const file of evidence) unlinkSync(join(cwd, file));
    expect((await run("init", "--update", "--cwd", cwd)).exitCode).toBe(0);
    expect(readManifestFile(path).vercel.cache.isrSignals).toEqual([]);
    expect((await run("plan", "--cwd", cwd)).exitCode).toBe(0);
    expect(guide()).toContain("No ISR signals were detected.");
    expect(guide()).not.toContain("ISR signals:");
  });

  it("refreshes the file name and runtime guidance across Next.js conventions (#189)", async () => {
    const cwd = copyFixture("next-postgres-vercel-minimal");
    const manifestPath = join(cwd, "epsylon.yaml");
    const guidePath = join(cwd, ".epsylon/MIGRATION.md");
    const edge = () => readManifestFile(manifestPath).vercel.edge;
    expect((await run("init", "--cwd", cwd)).exitCode).toBe(0);
    expect(edge()).toEqual({ edgeRoutes: [], middleware: false });
    mkdirSync(join(cwd, "src"), { recursive: true });
    const proxy = join(cwd, "src/proxy.ts");
    const middleware = join(cwd, "middleware.js");
    const source = "export default function handle() {}\n";
    writeFileSync(proxy, source);
    const refresh = async () => {
      expect((await run("init", "--update", "--cwd", cwd)).exitCode).toBe(0);
      expect((await run("plan", "--cwd", cwd)).exitCode).toBe(0);
      return readFileSync(guidePath, "utf8");
    };
    const guide = await refresh();
    expect(edge()).toMatchObject({ middleware: true, middlewareFiles: ["src/proxy.ts"] });
    expect(guide).toContain("`src/proxy.ts` already runs on Node.js");
    expect(guide).not.toMatch(/Edge-only APIs|Vercel Edge runtime|Middleware: not detected/);
    expect(readFileSync(proxy, "utf8")).toBe(source);
    renameSync(proxy, middleware);
    const updated = await refresh();
    expect(edge()).toMatchObject({ middleware: true, middlewareFiles: ["middleware.js"] });
    expect(updated).toContain("`middleware.js`");
    expect(updated).toContain("Edge-only APIs");
    expect(updated).not.toContain("proxy.ts");
    unlinkSync(middleware);
    expect(await refresh()).toContain("Middleware: not detected");
    expect(edge().middleware).toBe(false);
    expect(edge().middlewareFiles ?? []).toEqual([]);
  });

  it.each([
    ["npm@11.0.0", "package-lock.json", "npm ci"],
    ["pnpm@10.33.0", "pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
  ] as const)(
    "copies the schema before %s runs Prisma (#184, #193)",
    async (manager, lock, install) => {
      const cwd = copyFixture("next-prisma");
      const path = join(cwd, "package.json");
      const pkg = JSON.parse(readFileSync(path, "utf8"));
      const source = JSON.stringify({ ...pkg, packageManager: manager });
      writeFileSync(path, source);
      const init = await run("init", "--cwd", cwd);
      expect(init.exitCode).toBe(0);
      expect(init.stderr).toContain(`${lock} is used`);
      expect((await run("plan", "--cwd", cwd)).exitCode).toBe(0);
      expect(readFileSync(path, "utf8")).toBe(source);
      const dockerfile = readFileSync(join(cwd, ".epsylon/Dockerfile"), "utf8");
      expect(dockerfile.split(`RUN npm install -g ${manager}\n`)).toHaveLength(3);
      expect(dockerfile).toContain(
        `COPY package.json ${lock} ./\nCOPY prisma/schema.prisma ./prisma/schema.prisma\nRUN ${install}\n`,
      );
    },
  );

  it("writes four files for the minimal fixture and lists them in JSON", async () => {
    const cwd = copyFixture("next-postgres-vercel-minimal");
    await run("init", "--cwd", cwd);

    const human = await run("plan", "--cwd", cwd);
    expect(human.exitCode).toBe(0);
    expect(human.stderr).toBe("");
    const manifest = readManifestFile(join(cwd, "epsylon.yaml"));
    const expected = generatePlanFiles(manifest);
    expect(expected).toHaveLength(4);
    for (const file of expected) {
      const written = readFileSync(join(cwd, file.relativePath), "utf8");
      expect(written).toBe(file.contents);
      expect(human.stdout).toContain(file.relativePath.split("/").at(-1));
    }
    expect(existsSync(join(cwd, ".epsylon/Dockerfile"))).toBe(true);
    expect(existsSync(join(cwd, ".epsylon/docker-compose.yml"))).toBe(true);
    expect(existsSync(join(cwd, ".epsylon/docker-compose.local.yml"))).toBe(true);
    expect(existsSync(join(cwd, ".epsylon/MIGRATION.md"))).toBe(true);

    const json = await run("plan", "--cwd", cwd, "--json");
    expect(json.exitCode).toBe(0);
    expect(json.stderr).toBe("");
    const envelope = JSON.parse(json.stdout) as {
      schemaVersion: number;
      command: string;
      status: string;
      data: { outputs: string[] };
    };
    expect(envelope).toMatchObject({ schemaVersion: 1, command: "plan", status: "success" });
    expect(envelope.data.outputs).toHaveLength(4);
    expect(envelope.data.outputs.map((output) => output.split("/").at(-1))).toEqual([
      "Dockerfile",
      "docker-compose.yml",
      "docker-compose.local.yml",
      "MIGRATION.md",
    ]);
  });

  it("writes vercel-routing.mjs for the edge fixture, and the module loads", async () => {
    const cwd = copyFixture("next-edge-middleware");
    await run("init", "--cwd", cwd);
    const json = await run("plan", "--cwd", cwd, "--json");
    expect(json.exitCode).toBe(0);
    const outputs = (JSON.parse(json.stdout) as { data: { outputs: string[] } }).data.outputs;
    expect(outputs.map((output) => output.split("/").at(-1))).toEqual([
      "Dockerfile",
      "docker-compose.yml",
      "vercel-routing.mjs",
      "MIGRATION.md",
    ]);
    const routing = (await import(
      pathToFileURL(join(cwd, ".epsylon/vercel-routing.mjs")).href
    )) as {
      redirects: () => Promise<unknown>;
      headers: () => Promise<unknown>;
      rewrites: () => Promise<unknown>;
    };
    expect(await routing.redirects()).toEqual([
      { source: "/old", destination: "/new", permanent: false },
    ]);
    expect(await routing.headers()).toEqual([
      { source: "/(.*)", headers: [{ key: "X-Frame-Options", value: "DENY" }] },
    ]);
    expect(await routing.rewrites()).toEqual([
      { source: "/blog/:slug", destination: "/posts/:slug" },
    ]);
    const runbook = readFileSync(join(cwd, ".epsylon/MIGRATION.md"), "utf8");
    expect(runbook).toContain("1 redirects, 1 headers, 1 rewrites");
  });

  it("writes a blocking section for the kv fixture", async () => {
    const cwd = copyFixture("next-vercel-kv-blocking");
    await run("init", "--cwd", cwd);
    const planned = await run("plan", "--cwd", cwd);
    expect(planned.exitCode).toBe(0);
    const runbook = readFileSync(join(cwd, ".epsylon/MIGRATION.md"), "utf8");
    expect(runbook).toContain("## Blocking vendor services");
    expect(runbook).toContain("`@vercel/kv`");
    expect(runbook).toContain("## Advisory vendor services");
    expect(runbook).toContain("`@vercel/analytics`");
    expect(runbook).toContain("/api/cron");
  });

  it("does not write artefacts when the manifest is missing or invalid", async () => {
    const missing = mkdtempSync(join(tmpdir(), "epsylon-plan-"));
    const absent = await run("plan", "--cwd", missing, "--json");
    expect(absent.exitCode).toBe(1);
    expect(JSON.parse(absent.stdout)).toMatchObject({
      command: "plan",
      status: "error",
      errors: [{ code: MANIFEST_MISSING }],
    });
    expect(existsSync(join(missing, ".epsylon"))).toBe(false);

    const invalid = mkdtempSync(join(tmpdir(), "epsylon-plan-"));
    writeFileSync(join(invalid, "epsylon.yaml"), "schemaVersion: 2\n", "utf8");
    const rejected = await run("plan", "--cwd", invalid);
    expect(rejected.exitCode).toBe(1);
    expect(rejected.stderr.length).toBeGreaterThan(0);
    expect(existsSync(join(invalid, ".epsylon"))).toBe(false);
  });
});

function copyFixture(name: string): string {
  const dest = mkdtempSync(join(tmpdir(), "epsylon-plan-"));
  cpSync(join(fixtures, name), dest, { recursive: true });
  return dest;
}
