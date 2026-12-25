import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  COMPOSE_RELATIVE_PATH,
  DOCKERFILE_RELATIVE_PATH,
  LOCAL_COMPOSE_RELATIVE_PATH,
} from "../../src/generators/docker.js";
import {
  generateMigration,
  generatePlanFiles,
  MIGRATION_RELATIVE_PATH,
} from "../../src/generators/migration.js";
import { coolifyBlock } from "../../src/manifest/host.js";
import { type ManifestV1, manifestV1Schema } from "../../src/manifest/schema.js";

const snapshots = join(dirname(fileURLToPath(import.meta.url)), "snapshots");

describe("migration runbook", () => {
  it.each([15, 16, 17, 18, 19])(
    "uses Postgres %i in the local volume layout and import guide",
    (major) => {
      const manifest = sampleManifest();
      manifest.database.postgres.major = major;
      expect(manifestV1Schema.safeParse(manifest).success).toBe(true);
      const local = generatePlanFiles(manifest).find(
        (file) => file.relativePath === LOCAL_COMPOSE_RELATIVE_PATH,
      )?.contents;
      expect(local).toContain(`image: postgres:${major}-alpine`);
      expect(local).toContain(`postgres-data:/var/lib/postgresql${major >= 18 ? "" : "/data"}\n`);
      const guide = generateMigration(manifest);
      expect(guide).toContain(`Postgres ${major}, user`);
      expect(guide).toContain(`postgres:${major}-alpine`);
      expect(guide).toContain("database.postgres.major");
      expect(guide).not.toContain("change the image");
    },
  );
  it.each([14, 20, 17.1, "18", "pgvector/pgvector:pg18", null])(
    "rejects invalid majors and custom images (%s)",
    (value) => {
      const manifest = sampleManifest();
      expect(
        manifestV1Schema.shape.database.safeParse({
          postgres: { ...manifest.database.postgres, major: value },
        }).success,
      ).toBe(false);
    },
  );

  it("matches the minimal snapshot and lists four plan files", () => {
    const manifest = sampleManifest();
    const files = generatePlanFiles(manifest);
    expect(files.map((file) => file.relativePath)).toEqual([
      DOCKERFILE_RELATIVE_PATH,
      COMPOSE_RELATIVE_PATH,
      LOCAL_COMPOSE_RELATIVE_PATH,
      MIGRATION_RELATIVE_PATH,
    ]);
    expect(generateMigration(manifest)).toBe(
      readFileSync(join(snapshots, "MIGRATION.minimal.md"), "utf8"),
    );
  });

  it("matches the Dokploy snapshots and never names Coolify (#166)", () => {
    const manifest = sampleManifest({
      crons: [{ path: "/api/cron", schedule: "0 5 * * *" }],
      middleware: true,
      vendorServices: [
        { package: "@vercel/blob", impact: "blocking" },
        { package: "@vercel/kv", impact: "blocking" },
        { package: "@vercel/postgres", impact: "blocking" },
      ],
    });
    manifest.target = {
      dokploy: {
        apiUrl: null,
        composeId: "app1",
        postgresId: "pg1",
        backup: { destinationId: "dest1", schedule: "0 3 * * *", keepLast: 30 },
      },
    };
    const files = generatePlanFiles(manifest);
    for (const { relativePath, contents } of files) {
      expect(contents, relativePath).not.toMatch(/coolify/i);
    }
    const [, compose] = files;
    expect(compose?.contents).toBe(
      readFileSync(join(snapshots, "docker-compose.dokploy.yml"), "utf8"),
    );
    expect(generateMigration(manifest)).toBe(
      readFileSync(join(snapshots, "MIGRATION.dokploy.md"), "utf8"),
    );
  });

  it("moves a 0.3 Postgres with no shell on the server (#144)", () => {
    const manifest = sampleManifest();
    coolifyBlock(manifest).applicationUuid = "sjytzcrf42hqkh65uk7k5sde";
    const runbook = generateMigration(manifest);
    const section = runbook.slice(runbook.indexOf("## Move Postgres out of the Compose file"));
    expect(section).toContain("Execute Now");
    expect(section).toContain(
      '"source":"server","path":"/var/lib/docker/volumes/sjytzcrf42hqkh65uk7k5sde_postgres-data/_data/epsylon-move.dump"',
    );
    expect(section).toContain("`POSTGRES_PASSWORD` variable");
    expect(section.slice(0, section.indexOf("## Restore a backup"))).not.toMatch(
      /docker cp|\bscp\b|\bssh\b/,
    );

    coolifyBlock(manifest).databaseUuid = "db00000000000000000000001";
    expect(generateMigration(manifest)).not.toContain("## Move Postgres out of the Compose file");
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
    expect(runbook).toContain("adds a Valkey service");
    expect(runbook).toContain("### `@vercel/analytics`");
    expect(runbook).not.toMatch(/postgres:\/\/[^$\s]+:[^$\s]+@/);
    expect(runbook).not.toContain("KV_REST_API_TOKEN=");
  });

  it("gives each Vercel package its own guidance and an unknown one a fallback", () => {
    const runbook = generateMigration(
      sampleManifest({
        vendorServices: [
          { package: "@vercel/blob", impact: "blocking" },
          { package: "@vercel/postgres", impact: "blocking" },
          { package: "@vercel/edge-config", impact: "blocking" },
          { package: "@vercel/speed-insights", impact: "advisory" },
        ],
      }),
    );
    expect(runbook).toContain("S3-compatible object storage");
    expect(runbook).toContain("Point the app at `DATABASE_URL`, which `epsylon deploy` sets");
    expect(runbook).toContain("No specific replacement is recorded.");
    expect(runbook).toContain("Advisory only. Deploy can proceed.");
  });

  it("warns about a NEXT_PUBLIC_* variable marked secret", () => {
    const runbook = generateMigration(
      sampleManifest({
        variables: [{ name: "NEXT_PUBLIC_STRIPE_KEY", required: true, secret: true }],
      }),
    );
    expect(runbook).toContain(
      "Marked secret, so not passed to the build: `NEXT_PUBLIC_STRIPE_KEY`.",
    );
    expect(runbook).not.toContain("Read at build time");
  });

  it("describes edge, images, cache, and routing when they are detected", () => {
    const redirects = [{ source: "/old", destination: "/new", permanent: true }];
    const runbook = generateMigration(
      sampleManifest({
        variables: [],
        middleware: true,
        edgeRoutes: ["app/og/route.ts"],
        usesNextImage: true,
        unstableCache: true,
        isrSignals: ["app/page.tsx: revalidate"],
        redirects,
      }),
    );
    expect(runbook).toContain("No environment variable names were detected.");
    expect(runbook).toContain("- Middleware: detected. On Coolify this file runs in the Node.js");
    expect(runbook).toContain("  - `app/og/route.ts`");
    expect(runbook).toContain("`next/image` was detected. Add `sharp`");
    expect(runbook).toContain("`unstable_cache` was detected.");
    expect(runbook).toContain("- `app/page.tsx: revalidate`");
    expect(runbook).toContain(
      "`.epsylon/vercel-routing.mjs` holds it in Next.js format: 1 redirects, 0 headers, 0 rewrites.",
    );
    expect(runbook).toContain(
      'import { headers, redirects, rewrites } from "./.epsylon/vercel-routing.mjs";',
    );
    expect(runbook).not.toContain("Not converted");

    const skipped = generateMigration(
      sampleManifest({ redirects: [{ source: "/x", destination: "/y", statusCode: 418 }] }),
    );
    expect(skipped).toContain("Not converted, to handle by hand:");
    expect(skipped).toContain(
      "| redirect 1 | `/x` | left out | statusCode 418 is not one Next.js accepts (301, 302, 303, 307, 308) |",
    );
    expect(skipped).not.toContain("vercel-routing.mjs");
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
