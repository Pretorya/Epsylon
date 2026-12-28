import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runInit } from "../src/commands/init.js";
import { runPlan } from "../src/commands/plan.js";
import { readManifestFile, writeManifestFile } from "../src/manifest/document.js";

const projects: string[] = [];
afterEach(() => {
  for (const cwd of projects.splice(0)) rmSync(cwd, { force: true, recursive: true });
});

function fixture(
  files: Record<string, string>,
  scripts: Record<string, string> = { build: "next build" },
) {
  const cwd = mkdtempSync(join(tmpdir(), "epsylon-build-"));
  projects.push(cwd);
  const manifest = join(cwd, "epsylon.yaml");
  const pkg = {
    name: "demo",
    packageManager: "npm@10.9.2",
    dependencies: { next: "16.1.0" },
    scripts,
  };
  for (const [file, text] of Object.entries({ "package.json": JSON.stringify(pkg), ...files })) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  }
  function run(command: "init" | "plan" | "update", json = true) {
    let output = "";
    let errors = "";
    const io = {
      writeOut: (text: string) => {
        output += text;
      },
      writeErr: (text: string) => {
        errors += text;
      },
    };
    const code =
      command === "plan"
        ? runPlan({ cwd, json }, io)
        : runInit({ cwd, json, update: command === "update" }, io);
    expect(code).toBe(0);
    expect(output + errors).not.toContain("do-not-copy");
    if (json) expect(errors).toBe("");
    return json ? JSON.parse(output).data : errors;
  }
  return { cwd, manifest, run };
}

describe("build input diagnostics (#206)", () => {
  it("reports the SaaS starter import guard without enabling a private build input", () => {
    const { cwd, manifest, run } = fixture({
      "lib/db/drizzle.ts": 'if (!process.env.POSTGRES_URL) throw new Error("do-not-copy");',
      ".env.example": "POSTGRES_URL=do-not-copy",
    });
    const text = run("init", false);
    expect(text).toContain("POSTGRES_URL");
    expect(text).toContain("lib/db/drizzle.ts:1");
    expect(text).toContain("build: true");
    expect(text).toContain("Epsylon manages this connection");
    expect(text).not.toContain("deploy --env-file");
    expect(run("plan").buildInputs).toMatchObject([
      {
        name: "POSTGRES_URL",
        kind: "server",
        confidence: "possible",
        reason: "module-level validation",
      },
    ]);
    expect(readManifestFile(manifest).environment.variables[0]).not.toHaveProperty("build");
    expect(readFileSync(manifest, "utf8")).not.toContain("do-not-copy");
    for (const file of readdirSync(join(cwd, ".epsylon")))
      expect(readFileSync(join(cwd, ".epsylon", file), "utf8")).not.toContain("do-not-copy");
    expect(readFileSync(join(cwd, ".epsylon/Dockerfile"), "utf8")).not.toContain("POSTGRES_URL");
  });

  it("follows Umami's conditional check through npm-run-all and ignores unused scripts", () => {
    const { cwd, manifest, run } = fixture(
      {
        "scripts/check-env.js": 'if (!process.env.SKIP_DB_CHECK) checkMissing(["DATABASE_URL"]);',
        "check-db.js": "new URL(process.env.DATABASE_URL);",
        "scripts/unused.ts": "if (!process.env.UNUSED) throw Error();",
      },
      {
        build: "npm-run-all check:env check:db && next build",
        "check:env": "node scripts/check-env.js",
        "check:db": "node ./check-db.js",
        unused: "tsx scripts/unused.ts",
      },
    );
    expect(run("init").buildInputs).toContainEqual(
      expect.objectContaining({
        name: "DATABASE_URL",
        source: "scripts/check-env.js:1",
        confidence: "possible",
        reason: "build validation",
      }),
    );
    expect(readManifestFile(manifest).environment.variables).toEqual([]);
    expect(existsSync(join(cwd, ".epsylon"))).toBe(false);
    const plan = run("plan");
    expect(plan.buildInputs.map((item: { name: string }) => item.name)).toEqual([
      "DATABASE_URL",
      "SKIP_DB_CHECK",
    ]);
    expect(plan.buildInputs[0].action).toContain("add this name");
  });

  it("finds required schema keys without mistaking defaults or host credentials for inputs", () => {
    const { manifest, run } = fixture({
      "src/env.ts": `export const env = z.object({
        CMS_KEY: z.string().min(1),
        OPTIONAL: z.string().optional(),
        COLOR: z.string().default("do-not-copy"),
        DOKPLOY_API_KEY: z.string(),
        NODE_ENV: z.string()
      }).parse(process.env);`,
      ".env.example": "CMS_KEY=do-not-copy\nOPTIONAL=\nCOLOR=",
    });
    expect(run("init").buildInputs).toMatchObject([
      { name: "CMS_KEY", confidence: "possible", source: "src/env.ts:2" },
    ]);
    expect(
      readManifestFile(manifest).environment.variables.every((v) => !v.required && !v.build),
    ).toBe(true);
  });

  it("links a prerender query to Prisma's datasource and explains network access", () => {
    const { run } = fixture({
      "prisma/schema.prisma":
        'datasource db {\n provider = "postgresql"\n url = env("DATABASE_URL")\n}',
      "app/posts/page.tsx":
        "export default async function Posts(){ return await prisma.post.findMany(); }",
    });
    const [item] = run("init").buildInputs;
    expect(item).toMatchObject({
      name: "DATABASE_URL",
      source: "app/posts/page.tsx:1",
      confidence: "possible",
    });
    expect(item.action).toContain("reachable");
    expect(run("plan", false)).toContain("request time");
  });

  it("leaves runtime handlers, dynamic rendering, comments and fallback-only reads alone", () => {
    const { manifest, run } = fixture({
      "app/api/a/route.ts":
        'export function GET(){if (!process.env.TOKEN) throw Error(); return process.env["DATABASE_URL"]}',
      "app/page.tsx":
        'export const dynamic = "force-dynamic"; export default () => prisma.user.findMany()',
      "next.config.mjs": '// process.env.NOPE\nconst flag=process.env.FEATURE ?? "off";',
      "env.ts": 'const opt = process.env.OPTIONAL || "default"; const text = "process.env.FAKE";',
    });
    expect(run("init").buildInputs).toBeUndefined();
    expect(run("plan").buildInputs).toBeUndefined();
    expect(
      readManifestFile(manifest).environment.variables.map((v) => [v.name, v.required]),
    ).toEqual([
      ["DATABASE_URL", true],
      ["FEATURE", false],
      ["OPTIONAL", false],
      ["TOKEN", true],
    ]);
  });

  it("distinguishes confirmed checks, public arguments and static hooks, and preserves opt-ins", () => {
    const { manifest, run } = fixture(
      {
        "scripts/validate.ts":
          'if (!process.env["CMS_TOKEN"]) {throw Error("do-not-copy")}\nthrow Error("never execute")',
        ".env.example": "CMS_TOKEN=do-not-copy",
        "pages/index.tsx":
          "export const getStaticProps = async () => ({props:{x:process.env.CATALOG}});",
        "next.config.ts": "if (!process.env.NEXT_PUBLIC_SITE) throw Error();",
      },
      {
        build: `npm run validate && echo "\${ASSET_KEY:?do-not-copy}" && next build`,
        validate: "tsx scripts/validate.ts && pnpm run validate",
      },
    );
    const inputs = run("init").buildInputs;
    expect(inputs).toMatchObject([
      { name: "ASSET_KEY", confidence: "confirmed", source: "package.json scripts.build" },
      { name: "CATALOG", confidence: "possible", reason: "Next.js static rendering" },
      { name: "CMS_TOKEN", confidence: "confirmed", kind: "server" },
      {
        name: "NEXT_PUBLIC_SITE",
        confidence: "confirmed",
        kind: "public",
        action: expect.stringContaining("browser"),
      },
    ]);
    const doc = readManifestFile(manifest);
    for (const v of doc.environment.variables) {
      if (v.name === "CMS_TOKEN") v.build = true;
      if (v.name === "CATALOG") {
        v.required = false;
        v.build = false;
      }
    }
    writeManifestFile(manifest, doc);
    const update = run("update");
    expect(update.buildInputs[2].action).toContain("opted-in");
    expect(run("plan").buildInputs).toEqual(update.buildInputs);
    expect(readManifestFile(manifest).environment.variables).toEqual(doc.environment.variables);
  });
});
