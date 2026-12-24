import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { runInit } from "../src/commands/init.js";
import { runPlan } from "../src/commands/plan.js";
import {
  generateCompose,
  generateDockerfile,
  generateMigrationCompose,
} from "../src/generators/docker.js";
import { readManifestFile, writeManifestFile } from "../src/manifest/document.js";
import { manifestV1Schema } from "../src/manifest/schema.js";
import { checkMigrationPlan } from "../src/targets/migrations.js";

function project(scripts: Record<string, string> = { build: "next build" }) {
  const cwd = mkdtempSync(join(tmpdir(), "epsylon-migrations-"));
  const path = join(cwd, "epsylon.yaml");
  let messages = "";
  const write = (text: string) => {
    messages += text;
  };
  const io = { writeOut: write, writeErr: write };
  writeFileSync(
    join(cwd, "package.json"),
    JSON.stringify({ name: "shop", dependencies: { next: "16.1.0", pg: "8.16.0" }, scripts }),
  );
  return { cwd, path, io, messages: () => messages };
}

describe("database migrations and build variables (ADR-0013)", () => {
  it("discovers an added Prisma migration and respects an explicit opt-out on refresh", () => {
    const { cwd, path, io } = project({ postinstall: "prisma generate" });
    mkdirSync(join(cwd, "prisma"));
    writeFileSync(join(cwd, "prisma/schema.prisma"), 'datasource db { provider = "postgresql" }');
    expect(runInit({ cwd }, io)).toBe(0);
    expect(readManifestFile(path).database.migrations).toBeUndefined();
    const migration = join(cwd, "prisma/migrations/001");
    mkdirSync(migration, { recursive: true });
    writeFileSync(join(migration, "migration.sql"), "SELECT 1");
    expect(runInit({ cwd, update: true }, io)).toBe(0);
    const manifest = readManifestFile(path);
    expect(manifest.database.migrations).toBe("prisma");
    expect(generateDockerfile(manifest)).toContain(
      'CMD ["./node_modules/.bin/prisma","migrate","deploy"]',
    );
    expect(() => checkMigrationPlan(cwd, manifest)).toThrow(/plan/);
    manifest.database.migrations = null;
    writeManifestFile(path, manifest);
    expect(runInit({ cwd, update: true }, io)).toBe(0);
    expect(readManifestFile(path).database.migrations).toBeNull();
  });
  it("generates an isolated Drizzle job and an import procedure on Dokploy", () => {
    const { cwd, io, path } = project();
    mkdirSync(join(cwd, "drizzle"));
    writeFileSync(join(cwd, "drizzle/0000_first.sql"), "SELECT 1");
    writeFileSync(join(cwd, "drizzle.config.ts"), "const url = process.env.DIRECT_URL");
    expect(runInit({ cwd, target: "dokploy" }, io)).toBe(0);
    const manifest = readManifestFile(path);
    expect(manifest.database.migrations).toBe("drizzle");
    expect(runPlan({ cwd }, io)).toBe(0);
    const config = parse(generateMigrationCompose(manifest));
    expect(config.services.migrate.build).toMatchObject({ context: "..", target: "migrator" });
    expect(config.services.migrate.environment.DIRECT_URL).toBe(
      config.services.migrate.environment.DATABASE_URL,
    );
    expect(config.networks.default.name).toBe("dokploy-network");
    expect(config.services.completed.depends_on.migrate.condition).toBe(
      "service_completed_successfully",
    );
    expect(generateDockerfile(manifest)).toContain(
      'CMD ["./node_modules/.bin/drizzle-kit","migrate"]',
    );
    const runbook = readFileSync(join(cwd, ".epsylon/MIGRATION.md"), "utf8");
    expect(runbook).toContain("drizzle-kit migrate");
    expect(runbook).toContain("already includes the schema");
    manifest.database.migrations = ["node", "tasks/migrate.js", "foo && bar"];
    expect(generateDockerfile(manifest)).toContain('CMD ["node","tasks/migrate.js","foo && bar"]');
    manifest.database.migrations = ["node", "line\nbreak"];
    expect(manifestV1Schema.safeParse(manifest).success).toBe(false);
  });
  it.each([
    { build: "prisma migrate deploy && next build" },
    { postinstall: "prisma generate && prisma db push" },
    { build: "pnpm run db:migrate && next build", "db:migrate": "drizzle-kit migrate" },
  ])("blocks unsafe lifecycle scripts without printing their contents", (scripts) => {
    const { cwd, path, io, messages } = project({ ...scripts, prepare: "echo hunter2" });
    expect(runInit({ cwd }, io)).toBe(0);
    expect(runPlan({ cwd }, io)).not.toBe(0);
    expect(() => checkMigrationPlan(cwd, readManifestFile(path))).toThrow(/database.migrations/);
    expect(messages()).toContain("install/build");
    expect(messages()).not.toContain("hunter2");
  });
  it("keeps config names private until explicitly selected and validates the build allowlist", () => {
    const { cwd, path, io } = project();
    writeFileSync(join(cwd, "next.config.mjs"), "const token = process.env.CMS_TOKEN");
    expect(runInit({ cwd }, io)).toBe(0);
    const manifest = readManifestFile(path);
    const token = manifest.environment.variables.find((v) => v.name === "CMS_TOKEN");
    if (!token) throw Error("missing config variable");
    expect(generateDockerfile(manifest)).not.toContain(token.name);
    token.build = true;
    const docker = generateDockerfile(manifest);
    expect(docker).toContain("--mount=type=secret,id=CMS_TOKEN,env=CMS_TOKEN,required=true");
    expect(docker).not.toMatch(/(?:ARG|ENV) CMS_TOKEN/);
    const config = parse(generateCompose(manifest));
    expect(config.services.app.build.secrets).toEqual(["CMS_TOKEN"]);
    expect(config.secrets.CMS_TOKEN.environment).toBe("CMS_TOKEN");
    expect(config.services.app.build.args).not.toHaveProperty("CMS_TOKEN");
    for (const name of ["NEXT_PUBLIC_KEY", "COOLIFY_TOKEN", "DOKPLOY_API_KEY", "PATH"]) {
      token.name = name;
      expect(manifestV1Schema.safeParse(manifest).success).toBe(false);
    }
  });
});
