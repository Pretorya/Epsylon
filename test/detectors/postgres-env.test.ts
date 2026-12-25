import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectDatabase } from "../../src/detectors/database.js";
import { detectEnvironment } from "../../src/detectors/environment.js";
import { mergeFragments } from "../../src/detectors/merge.js";
import { detectStack } from "../../src/detectors/stack.js";
import { manifestV1Schema } from "../../src/manifest/schema.js";

const fixtures = join(import.meta.dirname, "..", "fixtures");
const databaseSchema = manifestV1Schema.pick({ database: true });
const environmentSchema = manifestV1Schema.pick({ environment: true });

describe("postgres and environment detectors", () => {
  it("distinguishes application reads from examples, tooling and platform names (#194)", () => {
    const cwd = tempDir();
    for (const dir of ["test", "scripts", "__tests__", "app"]) mkdirSync(join(cwd, dir));
    for (const path of [
      "test/a.ts",
      "scripts/db.mjs",
      "__tests__/a.ts",
      "app/a.spec.tsx",
      "playwright.config.ts",
    ]) {
      writeFileSync(
        join(cwd, path),
        "process.env.TOOL_TOKEN; process.env.DATABASE_URL; process.env.SHARED;",
      );
    }
    writeFileSync(join(cwd, ".env.example"), "ARCJET_KEY=\nCI=\nVERCEL_EXAMPLE=\nTOOL_TOKEN=\n");
    const names = [
      "NODE_ENV",
      "PORT",
      "HOSTNAME",
      "NEXT_RUNTIME",
      "VERCEL_URL",
      "NETLIFY",
      "RAILWAY_ENVIRONMENT",
      "TZ",
      "SHARED",
    ];
    writeFileSync(join(cwd, "app/page.tsx"), names.map((name) => `process.env.${name}`).join(";"));
    expect(detectEnvironment(cwd).environment).toEqual({
      vercelVariables: ["VERCEL_URL"],
      variables: [
        { name: "ARCJET_KEY", required: false, secret: false },
        { name: "SHARED", required: true, secret: false },
        { name: "TOOL_TOKEN", required: false, secret: true },
        { name: "TZ", required: false, secret: false },
      ],
    });
    expect(detectDatabase(cwd).database.postgres.detected).toBe(false);
  });

  it("recognises exact direct URLs in examples, application code and Prisma (#195)", () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env.example"), "DATABASE_URL_UNPOOLED=\nPOSTGRES_REPLICA_URL=\n");
    writeFileSync(
      join(cwd, "db.ts"),
      "process.env.DIRECT_DATABASE_URL; process.env.DIRECT_URL_REPLICA;",
    );
    writeFileSync(join(cwd, "schema.prisma"), '  directUrl = env("DIRECT_URL")');
    expect(detectDatabase(cwd).database.postgres).toEqual({
      detected: true,
      hints: { envVarNames: ["DATABASE_URL_UNPOOLED", "DIRECT_DATABASE_URL", "DIRECT_URL"] },
    });
    expect(detectEnvironment(cwd).environment.variables).toContainEqual({
      name: "DIRECT_URL",
      secret: true,
      required: true,
    });
  });

  it("reads direct settings from Prisma config without executing it or requiring tooling (#195)", () => {
    const cwd = tempDir();
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({ dependencies: { "@prisma/extension-accelerate": "1" } }),
    );
    writeFileSync(
      join(cwd, "prisma.config.ts"),
      'throw new Error("never run"); env("DIRECT_URL"); process.env.DIRECT_DATABASE_URL; process.env.TOOL_TOKEN;',
    );
    expect(detectDatabase(cwd).database).toEqual({
      prismaAccelerate: true,
      postgres: { detected: true, hints: { envVarNames: ["DIRECT_DATABASE_URL", "DIRECT_URL"] } },
    });
    expect(detectEnvironment(cwd).environment.variables).toEqual([
      { name: "DIRECT_DATABASE_URL", required: false, secret: true },
      { name: "DIRECT_URL", required: false, secret: true },
    ]);
  });

  it("reads Postgres and env names from the minimal fixture", () => {
    const database = detectDatabase(join(fixtures, "next-postgres-vercel-minimal"));
    const environment = detectEnvironment(join(fixtures, "next-postgres-vercel-minimal"));

    expect(database).toEqual({
      database: {
        postgres: {
          detected: true,
          hints: { envVarNames: ["DATABASE_URL", "POSTGRES_URL"] },
        },
      },
    });
    expect(environment).toEqual({
      environment: {
        variables: [
          { name: "DATABASE_URL", required: true, secret: true },
          { name: "NEXT_PUBLIC_APP_URL", required: false, secret: false },
          { name: "POSTGRES_URL", required: false, secret: true },
        ],
      },
    });
    expect(databaseSchema.parse(database)).toEqual(database);
    expect(environmentSchema.parse(environment)).toEqual(environment);
  });

  it("finds neither Postgres nor env names on the edge fixture", () => {
    const cwd = join(fixtures, "next-edge-middleware");
    expect(detectDatabase(cwd)).toEqual({
      database: { postgres: { detected: false, hints: { envVarNames: [] } } },
    });
    expect(detectEnvironment(cwd).environment.variables).toEqual([]);
  });

  it("keeps KV names and does not treat them as Postgres", () => {
    const cwd = join(fixtures, "next-vercel-kv-blocking");
    expect(detectDatabase(cwd).database.postgres).toEqual({
      detected: false,
      hints: { envVarNames: [] },
    });
    expect(detectEnvironment(cwd).environment.variables).toEqual([
      { name: "KV_REST_API_READ_ONLY_TOKEN", required: false, secret: true },
      { name: "KV_REST_API_TOKEN", required: true, secret: true },
      { name: "KV_REST_API_URL", required: false, secret: true },
      { name: "KV_URL", required: false, secret: true },
    ]);
  });

  it("merges stack, database, and environment fragments", () => {
    const cwd = join(fixtures, "next-postgres-vercel-minimal");
    const merged = mergeFragments(detectStack(cwd), detectDatabase(cwd), detectEnvironment(cwd));
    expect(merged).toMatchObject({
      stack: { framework: "nextjs", packageManager: "pnpm" },
      database: { postgres: { detected: true } },
      environment: { variables: expect.any(Array) },
    });
  });

  it("drops example values and marks code references as required", () => {
    const cwd = tempDir();
    writeFileSync(
      join(cwd, ".env.example"),
      [
        "# comment",
        "export POSTGRES_URL=postgres://user:super-secret@localhost/db",
        "OPTIONAL=",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(join(cwd, ".env.local.example"), "PUBLIC_FLAG=1\n", "utf8");
    mkdirSync(join(cwd, "app"));
    writeFileSync(
      join(cwd, "app", "page.tsx"),
      'const url = process.env["DATABASE_URL"]; const site = import.meta.env.NEXT_PUBLIC_API_TOKEN;',
      "utf8",
    );

    const environment = detectEnvironment(cwd);
    expect(JSON.stringify(environment)).not.toContain("super-secret");
    expect(environment.environment.variables).toEqual([
      { name: "DATABASE_URL", required: true, secret: true },
      { name: "NEXT_PUBLIC_API_TOKEN", required: true, secret: false },
      { name: "OPTIONAL", required: false, secret: false },
      { name: "POSTGRES_URL", required: false, secret: true },
      { name: "PUBLIC_FLAG", required: false, secret: false },
    ]);
    expect(detectDatabase(cwd).database.postgres).toEqual({
      detected: true,
      hints: { envVarNames: ["DATABASE_URL", "POSTGRES_URL"] },
    });
  });

  it("detects the pg package even when no Postgres env name exists", () => {
    const cwd = tempDir();
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({ dependencies: { pg: "8.13.1" } }),
      "utf8",
    );
    expect(detectDatabase(cwd)).toEqual({
      database: { postgres: { detected: true, hints: { envVarNames: [] } } },
    });
  });
});

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "epsylon-env-"));
}
