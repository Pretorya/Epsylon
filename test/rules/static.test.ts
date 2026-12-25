import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generatePlanFiles } from "../../src/generators/migration.js";
import { serializeManifestYaml } from "../../src/manifest/document.js";
import { type ManifestV1, manifestV1Schema } from "../../src/manifest/schema.js";
import {
  databaseNotPublic,
  type EvaluationInput,
  evaluateStaticRules,
  loadBundledRules,
  type RuleDefinition,
  secretsNotInRepo,
  thirdPartyDataEu,
  tlsPublicEntrypoints,
} from "../../src/rules/index.js";

const rules = new Map(loadBundledRules().map((rule) => [rule.id, rule]));

function rule(id: RuleDefinition["id"]): RuleDefinition {
  const found = rules.get(id);
  if (found === undefined) {
    throw new Error(`missing rule ${id}`);
  }
  return found;
}

describe("static evaluators", () => {
  it("is unverifiable when .epsylon is missing and still scans package.json", () => {
    const cwd = mkdtempSync(join(tmpdir(), "epsylon-static-"));
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ dependencies: { next: "15.1.0" } }));
    const input = evaluation(cwd);

    for (const definition of [
      rule("secrets-not-in-repo"),
      rule("tls-public-entrypoints"),
      rule("database-not-public"),
    ]) {
      const result = evaluateStaticRules([definition], input)[0];
      expect(result).toMatchObject({
        outcome: "unverifiable",
        evidence: "static",
        remediation: "Run epsylon plan.",
      });
      expect(result?.message).toContain(".epsylon/");
    }

    expect(thirdPartyDataEu(rule("third-party-data-eu"), input)).toMatchObject({
      outcome: "pass",
      evidence: "static",
    });
  });

  it("passes secrets, database exposure, and TLS on generated Coolify compose", () => {
    const cwd = writeGenerated();
    const input = evaluation(cwd);
    expect(secretsNotInRepo(rule("secrets-not-in-repo"), input)).toMatchObject({
      outcome: "pass",
      evidence: "static",
    });
    expect(databaseNotPublic(rule("database-not-public"), input)).toMatchObject({
      outcome: "pass",
      evidence: "static",
    });
    const tls = tlsPublicEntrypoints(rule("tls-public-entrypoints"), input);
    expect(tls).toMatchObject({ outcome: "pass", evidence: "static" });
  });

  it("distinguishes a Compose database alias from a literal default (#192)", () => {
    const cwd = writeGenerated();
    const file = join(cwd, ".epsylon/docker-compose.yml");
    const check = () => secretsNotInRepo(rule("secrets-not-in-repo"), evaluation(cwd));
    writeFileSync(file, `DATABASE_URL_UNPOOLED: \${DATABASE_URL_UNPOOLED:-\${DATABASE_URL}}\n`);
    expect(check().outcome).toBe("pass");
    writeFileSync(file, `DATABASE_URL_UNPOOLED: \${DATABASE_URL_UNPOOLED:-literal-default}\n`);
    const result = check();
    expect(result.outcome).toBe("fail");
    expect(result.message).not.toContain("literal-default");
  });

  it("flags a plaintext secret without repeating the value", () => {
    const cwd = writeGenerated();
    writeFileSync(
      join(cwd, ".epsylon/secrets.env"),
      `API_TOKEN=hunter2\nPOSTGRES_PASSWORD=\${POSTGRES_PASSWORD}\n`,
      "utf8",
    );
    const result = secretsNotInRepo(rule("secrets-not-in-repo"), evaluation(cwd));
    expect(result.outcome).toBe("fail");
    expect(result.evidence).toBe("static");
    expect(result.message).toContain("API_TOKEN");
    expect(result.message).not.toContain("hunter2");
  });

  it("flags a published database port and allows a localhost bind", () => {
    const exposed = composeTree(
      'services:\n  postgres:\n    image: postgres:16-alpine\n    ports:\n      - "5432:5432"\n',
    );
    expect(databaseNotPublic(rule("database-not-public"), evaluation(exposed)).outcome).toBe(
      "fail",
    );

    const local = composeTree(
      'services:\n  postgres:\n    image: postgres:16-alpine\n    ports:\n      - "127.0.0.1:5432:5432"\n',
    );
    expect(databaseNotPublic(rule("database-not-public"), evaluation(local)).outcome).toBe("pass");

    const none = composeTree("services:\n  app:\n    image: node:22-alpine\n");
    // Postgres detected but not in the Compose file: the standalone Coolify database (ADR-0011).
    const managed = databaseNotPublic(rule("database-not-public"), evaluation(none));
    expect(managed).toMatchObject({ outcome: "pass", evidence: "static" });
    expect(managed.message).toContain("standalone Coolify database");
    const withoutPostgres = { cwd: none, manifest: withoutPostgresManifest() };
    expect(databaseNotPublic(rule("database-not-public"), withoutPostgres)).toMatchObject({
      outcome: "not_applicable",
      evidence: "static",
    });
  });

  it("accepts TLS labels and port 443", () => {
    const labeled = composeTree(
      'services:\n  app:\n    ports:\n      - "3000:3000"\n    labels:\n      - traefik.http.routers.app.tls=true\n',
    );
    expect(tlsPublicEntrypoints(rule("tls-public-entrypoints"), evaluation(labeled)).outcome).toBe(
      "pass",
    );

    const https = composeTree('services:\n  app:\n    ports:\n      - "443:443"\n');
    expect(tlsPublicEntrypoints(rule("tls-public-entrypoints"), evaluation(https)).outcome).toBe(
      "pass",
    );
  });

  it("fails when a catalogued dependency is installed", () => {
    const cwd = mkdtempSync(join(tmpdir(), "epsylon-static-"));
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        dependencies: { next: "15.1.0" },
        devDependencies: { "@vercel/analytics": "1.4.1" },
      }),
    );
    const result = thirdPartyDataEu(rule("third-party-data-eu"), evaluation(cwd));
    expect(result).toMatchObject({ outcome: "fail", evidence: "static", severity: "warning" });
    expect(result.message).toContain("@vercel/analytics");
    expect(result.message).toContain("analytics");
  });

  it("reports all matches once per service alongside storage findings", () => {
    const cwd = mkdtempSync(join(tmpdir(), "epsylon-saas-"));
    const input = evaluation(cwd);
    input.manifest.compliance.objectStorage = { region: "us-east-1" };
    const dependencies = {
      "@sentry/nextjs": "1",
      "@sentry/react": "1",
      "posthog-js": "1",
      "@clerk/nextjs": "1",
      resend: "1",
      stripe: "1",
      openai: "1",
      "@upstash/redis": "1",
      "@supabase/ssr": "1",
      "@intercom/messenger-js-sdk": "1",
    };
    const devDependencies = {
      "@sentry/node": "1",
      "@sentry/react": "1",
      "posthog-node": "1",
      "@stripe/stripe-js": "1",
    };
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ dependencies, devDependencies }));
    const result = thirdPartyDataEu(rule("third-party-data-eu"), input);
    expect(result).toMatchObject({ outcome: "fail", severity: "warning", evidence: "static" });
    expect(result.message).toContain("Object storage region us-east-1 is not in the EU.");
    expect(result.remediation).toContain("compliance.objectStorage.region");
    const lines = result.message.split("\n").slice(1);
    expect(lines).toHaveLength(9);
    for (const service of [
      "Sentry",
      "PostHog",
      "Clerk",
      "Resend",
      "Stripe",
      "OpenAI",
      "Upstash Redis",
      "Supabase",
      "Intercom",
    ]) {
      expect(lines.filter((line) => line.includes(`- ${service} via`))).toHaveLength(1);
    }
    expect(result.message).toContain(
      "@sentry/nextjs, @sentry/node, @sentry/react (error tracking)",
    );
    expect(result.message).toContain("eu.i.posthog.com");
    expect(result.message).toContain("eu.api.openai.com");
    expect(result.message).toContain("service regions were not checked");
  });

  it("limits a pass to known direct dependency names", () => {
    const cwd = mkdtempSync(join(tmpdir(), "epsylon-saas-"));
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        dependencies: { "stripe-local": "1", "@sentry/unlisted": "1" },
        scripts: { build: "openai" },
      }),
    );
    const result = thirdPartyDataEu(rule("third-party-data-eu"), evaluation(cwd));
    expect(result.outcome).toBe("pass");
    expect(result.message).toContain("Only known packages in dependencies and devDependencies");
  });

  it("evaluates only static rules", () => {
    const cwd = writeGenerated();
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ dependencies: { next: "15.1.0" } }));
    const results = evaluateStaticRules(loadBundledRules(), evaluation(cwd));
    expect(results.map((result) => result.id)).toEqual([
      "secrets-not-in-repo",
      "tls-public-entrypoints",
      "database-not-public",
      "third-party-data-eu",
    ]);
    expect(results.every((result) => result.evidence === "static")).toBe(true);
  });
});

function withoutPostgresManifest(): ManifestV1 {
  const manifest = sampleManifest();
  manifest.database.postgres.detected = false;
  manifest.database.postgres.hints.envVarNames = [];
  return manifest;
}

function evaluation(cwd: string): EvaluationInput {
  return { cwd, manifest: sampleManifest() };
}

function writeGenerated(): string {
  const cwd = mkdtempSync(join(tmpdir(), "epsylon-static-"));
  const manifest = sampleManifest();
  writeFileSync(join(cwd, "epsylon.yaml"), serializeManifestYaml(manifest), "utf8");
  for (const file of generatePlanFiles(manifest)) {
    const path = join(cwd, file.relativePath);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, file.contents, "utf8");
  }
  return cwd;
}

function composeTree(compose: string): string {
  const cwd = mkdtempSync(join(tmpdir(), "epsylon-static-"));
  mkdirSync(join(cwd, ".epsylon"));
  writeFileSync(join(cwd, ".epsylon/docker-compose.yml"), compose, "utf8");
  writeFileSync(join(cwd, "epsylon.yaml"), "schemaVersion: 1\n", "utf8");
  return cwd;
}

function sampleManifest(): ManifestV1 {
  return manifestV1Schema.parse({
    schemaVersion: 1,
    project: { name: "demo", root: "." },
    stack: { framework: "nextjs", nextVersion: "15.1.0", packageManager: "pnpm" },
    database: { postgres: { detected: true, hints: { envVarNames: ["DATABASE_URL"] } } },
    environment: {
      variables: [
        { name: "DATABASE_URL", required: true, secret: true },
        { name: "NEXT_PUBLIC_APP_URL", required: false, secret: false },
      ],
    },
    compliance: { hosting: { region: null } },
    vercel: {
      projectDetected: false,
      crons: [],
      edge: { edgeRoutes: [], middleware: false },
      images: { usesNextImage: false },
      cache: { isrSignals: [], unstableCache: false },
      vendorServices: [],
      routing: { redirects: [], headers: [] },
    },
    target: { coolify: { apiUrl: null, teamSlug: null, applicationUuid: null } },
  });
}
