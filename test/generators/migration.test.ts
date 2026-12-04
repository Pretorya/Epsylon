import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { COMPOSE_RELATIVE_PATH, DOCKERFILE_RELATIVE_PATH } from "../../src/generators/docker.js";
import {
  generateMigration,
  generatePlanFiles,
  MIGRATION_RELATIVE_PATH,
} from "../../src/generators/migration.js";
import { type ManifestV1, manifestV1Schema } from "../../src/manifest/schema.js";

const snapshots = join(dirname(fileURLToPath(import.meta.url)), "snapshots");

describe("migration runbook", () => {
  it("matches the minimal snapshot and lists three plan files", () => {
    const manifest = sampleManifest();
    const files = generatePlanFiles(manifest);
    expect(files.map((file) => file.relativePath)).toEqual([
      DOCKERFILE_RELATIVE_PATH,
      COMPOSE_RELATIVE_PATH,
      MIGRATION_RELATIVE_PATH,
    ]);
    expect(generateMigration(manifest)).toBe(
      readFileSync(join(snapshots, "MIGRATION.minimal.md"), "utf8"),
    );
  });

  it("gives blocking packages their own section", () => {
    const manifest = sampleManifest({
      projectName: "next-vercel-kv-blocking",
      packageManager: "yarn",
      nextVersion: "15.0.0",
      postgres: false,
      variables: [
        { name: "KV_REST_API_TOKEN", required: true, secret: true },
        { name: "KV_URL", required: false, secret: true },
      ],
      vendorServices: [
        { package: "@vercel/analytics", impact: "advisory" },
        { package: "@vercel/kv", impact: "blocking" },
      ],
      crons: [{ path: "/api/cron", schedule: "0 0 * * *" }],
    });
    const runbook = generateMigration(manifest);
    expect(runbook).toBe(readFileSync(join(snapshots, "MIGRATION.blocking.md"), "utf8"));
    expect(runbook.indexOf("## Blocking vendor services")).toBeLessThan(
      runbook.indexOf("## Advisory vendor services"),
    );
    expect(runbook).toContain("### `@vercel/kv`");
    expect(runbook).toContain("Redis-compatible store");
    expect(runbook).toContain("### `@vercel/analytics`");
    expect(runbook).not.toMatch(/postgres:\/\/[^$\s]+:[^$\s]+@/);
    expect(runbook).not.toContain("KV_REST_API_TOKEN=");
  });
});

function sampleManifest(options?: {
  projectName?: string;
  packageManager?: ManifestV1["stack"]["packageManager"];
  nextVersion?: string | null;
  postgres?: boolean;
  variables?: ManifestV1["environment"]["variables"];
  vendorServices?: ManifestV1["vercel"]["vendorServices"];
  crons?: ManifestV1["vercel"]["crons"];
  middleware?: boolean;
  edgeRoutes?: string[];
  usesNextImage?: boolean;
  isrSignals?: string[];
  unstableCache?: boolean;
  redirects?: ManifestV1["vercel"]["routing"]["redirects"];
  headers?: ManifestV1["vercel"]["routing"]["headers"];
}): ManifestV1 {
  const postgres = options?.postgres ?? true;
  return manifestV1Schema.parse({
    schemaVersion: 1,
    project: { name: options?.projectName ?? "demo", root: "." },
    stack: {
      framework: "nextjs",
      nextVersion: options?.nextVersion === undefined ? "15.1.0" : options.nextVersion,
      packageManager: options?.packageManager ?? "pnpm",
    },
    database: {
      postgres: {
        detected: postgres,
        hints: { envVarNames: postgres ? ["DATABASE_URL"] : [] },
      },
    },
    environment: {
      variables: options?.variables ?? [
        { name: "DATABASE_URL", required: true, secret: true },
        { name: "NEXT_PUBLIC_APP_URL", required: false, secret: false },
      ],
    },
    compliance: { hosting: { region: null } },
    vercel: {
      projectDetected: true,
      crons: options?.crons ?? [],
      edge: {
        edgeRoutes: options?.edgeRoutes ?? [],
        middleware: options?.middleware ?? false,
      },
      images: { usesNextImage: options?.usesNextImage ?? false },
      cache: {
        isrSignals: options?.isrSignals ?? [],
        unstableCache: options?.unstableCache ?? false,
      },
      vendorServices: options?.vendorServices ?? [],
      routing: {
        redirects: options?.redirects ?? [],
        headers: options?.headers ?? [],
      },
    },
    target: { coolify: { apiUrl: null, teamSlug: null, applicationUuid: null } },
  });
}
