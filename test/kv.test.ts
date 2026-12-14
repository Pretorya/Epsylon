import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { readEnvFile } from "../src/env-file.js";
import { kvUrlNames, usesKv } from "../src/generators/docker.js";
import { readManifestFile } from "../src/manifest/document.js";
import { buildProgram } from "../src/program.js";
import { dataVolumesIdentified } from "../src/rules/evaluators/declared.js";
import { databaseNotPublic, secretsNotInRepo } from "../src/rules/evaluators/static.js";
import { loadBundledRules } from "../src/rules/load.js";
import { collectServiceEnv } from "../src/targets/coolify/inputs.js";

/** Valkey service for `@vercel/kv` (#141), on the golden kv fixture. */

const fixtures = join(import.meta.dirname, "fixtures");

afterEach(() => {
  process.exitCode = undefined;
});

async function run(...args: string[]) {
  let stdout = "";
  const program = buildProgram({
    writeOut: (text) => {
      stdout += text;
    },
    writeErr: () => {},
  }).exitOverride();
  await program.parseAsync(args, { from: "user" });
  return { stdout, exitCode: process.exitCode };
}

async function plannedKvFixture(): Promise<string> {
  const cwd = mkdtempSync(join(tmpdir(), "epsylon-kv-"));
  cpSync(join(fixtures, "next-vercel-kv-blocking"), cwd, { recursive: true });
  expect((await run("init", "--cwd", cwd)).exitCode).toBe(0);
  expect((await run("plan", "--cwd", cwd)).exitCode).toBe(0);
  return cwd;
}

function rule(id: string) {
  const found = loadBundledRules().find((item) => item.id === id);
  if (found === undefined) throw new Error(id);
  return found;
}

interface Compose {
  services: Record<
    string,
    {
      image?: string;
      ports?: unknown;
      command?: string[];
      environment?: Record<string, string>;
      volumes?: string[];
      depends_on?: Record<string, { condition: string }>;
      healthcheck?: { test: string[] };
    }
  >;
  volumes?: Record<string, unknown>;
}

describe("Valkey for @vercel/kv", () => {
  it("adds a private, password-protected Valkey service and points the app at it", async () => {
    const cwd = await plannedKvFixture();
    const text = readFileSync(join(cwd, ".epsylon/docker-compose.yml"), "utf8");
    const compose = parse(text) as Compose;
    const kv = compose.services.kv;
    const app = compose.services.app;

    expect(kv?.image).toBe("valkey/valkey:8-alpine");
    expect(kv?.ports).toBeUndefined();
    expect(kv?.command).toEqual([
      "valkey-server",
      "--requirepass",
      ["$", "{KV_PASSWORD}"].join(""),
      "--appendonly",
      "yes",
    ]);
    expect(kv?.volumes).toEqual(["kv-data:/data"]);
    expect(compose.volumes).toHaveProperty("kv-data");
    expect(kv?.healthcheck?.test).toEqual(["CMD", "valkey-cli", "ping"]);
    expect(app?.depends_on).toEqual({ kv: { condition: "service_healthy" } });

    const url = ["redis://default:", "$", "{KV_PASSWORD}@kv:6379"].join("");
    expect(app?.environment?.REDIS_URL).toBe(url);
    expect(app?.environment?.KV_URL).toBe(url);
    // The Upstash REST names stay plain interpolations: the user removes them with the client.
    expect(app?.environment?.KV_REST_API_TOKEN).toBe(["$", "{KV_REST_API_TOKEN}"].join(""));
    // No password value anywhere in the generated files.
    expect(text).not.toMatch(/requirepass", "[^$]/);
  });

  it("passes secrets, database exposure and data volume rules", async () => {
    const cwd = await plannedKvFixture();
    const manifest = readManifestFile(join(cwd, "epsylon.yaml"));
    const input = { cwd, manifest };
    expect(secretsNotInRepo(rule("secrets-not-in-repo"), input).outcome).toBe("pass");
    expect(databaseNotPublic(rule("database-not-public"), input)).toMatchObject({
      outcome: "pass",
      message: "The database is not published on a public port.",
    });
    expect(dataVolumesIdentified(rule("data-volumes-identified"), input)).toMatchObject({
      outcome: "pass",
      message: "Named data volume: kv-data.",
    });

    // A published Valkey port fails like a database, and a literal password is still a secret.
    const composePath = join(cwd, ".epsylon/docker-compose.yml");
    const original = readFileSync(composePath, "utf8");
    writeFileSync(
      composePath,
      original.replace(
        "    volumes:\n      - kv-data:/data",
        '    ports:\n      - "6379:6379"\n    volumes:\n      - kv-data:/data',
      ),
      "utf8",
    );
    expect(databaseNotPublic(rule("database-not-public"), input)).toMatchObject({
      outcome: "fail",
    });
    writeFileSync(
      composePath,
      original.replace(["$", "{KV_PASSWORD}@kv"].join(""), "hunter2@kv"),
      "utf8",
    );
    expect(secretsNotInRepo(rule("secrets-not-in-repo"), input).outcome).toBe("fail");
  });

  it("keeps the service once @vercel/kv is gone but KV_URL stays", async () => {
    const cwd = await plannedKvFixture();
    const manifest = readManifestFile(join(cwd, "epsylon.yaml"));
    expect(usesKv(manifest)).toBe(true);
    manifest.vercel.vendorServices = manifest.vercel.vendorServices.filter(
      (service) => service.package !== "@vercel/kv",
    );
    expect(usesKv(manifest)).toBe(true);
    expect(kvUrlNames(manifest)).toEqual(["KV_URL", "REDIS_URL"]);
    manifest.environment.variables = manifest.environment.variables.filter(
      (variable) => variable.name !== "KV_URL",
    );
    expect(usesKv(manifest)).toBe(false);
    expect(kvUrlNames(manifest)).toEqual([]);
  });

  it("leaves the Valkey URLs to the Compose file in deploy and --env-file", async () => {
    const cwd = await plannedKvFixture();
    const manifest = readManifestFile(join(cwd, "epsylon.yaml"));
    const filled = Object.fromEntries(
      manifest.environment.variables.map((variable) => [variable.name, "value"]),
    );
    delete filled.KV_URL;
    const envs = collectServiceEnv(manifest, filled);
    expect(envs.map((env) => env.key)).not.toContain("KV_URL");
    expect(envs.map((env) => env.key)).not.toContain("REDIS_URL");

    expect(() =>
      collectServiceEnv(manifest, { ...filled, KV_URL: "rediss://default:x@upstash.io" }),
    ).toThrow(/KV_URL is set in the environment, but the generated Compose file points it/);

    const envFile = join(cwd, ".env.production");
    writeFileSync(envFile, "KV_URL=rediss://default:x@upstash.io\nCRON_SECRET=s\n", "utf8");
    const read = readEnvFile(envFile, ".env.production", manifest);
    expect(read.setByDeploy).toEqual(["KV_URL"]);
    expect(read.values).toEqual({ CRON_SECRET: "s" });
  });
});
