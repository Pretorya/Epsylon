import { describe, expect, it } from "vitest";
import { postgresCopySection } from "../../src/generators/postgres-copy.js";
import { type ManifestV1, manifestV1Schema } from "../../src/manifest/schema.js";

function manifest(options: {
  detected?: boolean;
  names?: string[];
  vercelPostgres?: boolean;
  applicationUuid?: string | null;
}): ManifestV1 {
  return manifestV1Schema.parse({
    schemaVersion: 1,
    project: { name: "demo", root: "." },
    stack: { framework: "nextjs", nextVersion: "15.1.0", packageManager: "pnpm" },
    database: {
      postgres: {
        detected: options.detected ?? true,
        hints: { envVarNames: options.names ?? [] },
      },
    },
    environment: { variables: [] },
    compliance: { hosting: { region: null } },
    vercel: {
      projectDetected: true,
      crons: [],
      edge: { edgeRoutes: [], middleware: false },
      images: { usesNextImage: false },
      cache: { isrSignals: [], unstableCache: false },
      vendorServices: options.vercelPostgres
        ? [{ package: "@vercel/postgres", impact: "blocking" }]
        : [],
      routing: { redirects: [], headers: [] },
    },
    target: {
      coolify: { apiUrl: null, teamSlug: null, applicationUuid: options.applicationUuid ?? null },
    },
  });
}

describe("postgresCopySection", () => {
  it("says there is nothing to copy without Postgres", () => {
    expect(postgresCopySection(manifest({ detected: false }))).toBe(
      "No Postgres database was detected, so there is no data to copy.\n",
    );
  });

  it("uses Vercel's direct URL when the POSTGRES_* names are there", () => {
    const section = postgresCopySection(
      manifest({ names: ["POSTGRES_URL", "POSTGRES_URL_NON_POOLING"], vercelPostgres: true }),
    );
    expect(section).toContain("Source: Vercel Postgres or a Vercel storage integration (Neon)");
    expect(section).toContain("vercel env pull .env.source --environment=production");
    expect(section).toContain(`export SOURCE_DATABASE_URL="\${POSTGRES_URL_NON_POOLING}"`);
    expect(section).toContain("Delete `.env.source` afterwards.");
  });

  it("falls back to POSTGRES_URL, then to the package alone", () => {
    expect(postgresCopySection(manifest({ names: ["POSTGRES_URL"] }))).toContain(
      `export SOURCE_DATABASE_URL="\${POSTGRES_URL}"`,
    );
    expect(postgresCopySection(manifest({ vercelPostgres: true }))).toContain(
      `export SOURCE_DATABASE_URL="\${POSTGRES_URL_NON_POOLING}"`,
    );
  });

  it("prompts for a DATABASE_URL source without writing a value", () => {
    const section = postgresCopySection(manifest({ names: ["DATABASE_URL"] }));
    expect(section).toContain("Source: the database in `DATABASE_URL`.");
    expect(section).toContain("read -rsp 'Source database URL (direct connection): '");
    expect(section).toContain('--dbname="$SOURCE_DATABASE_URL"');
  });

  it("uses the libpq PG* variables without a URL", () => {
    const section = postgresCopySection(manifest({ names: ["PGHOST", "PGUSER"] }));
    expect(section).toContain("libpq `PG*` variables");
    expect(section).toContain(
      "pg_dump --format=custom --no-owner --no-privileges --file=epsylon.dump",
    );
    expect(section).toContain('psql -At -c "$COUNT_ROWS" > source-counts.txt');
    expect(section).not.toContain("SOURCE_DATABASE_URL");
  });

  it("prompts when only a Postgres package was found", () => {
    const section = postgresCopySection(manifest({}));
    expect(section).toContain("a Postgres package was found but no connection variable");
    expect(section).toContain("read -rsp");
  });

  it("imports into the Coolify database through the UI or the API, with no shell", () => {
    const section = postgresCopySection(manifest({ names: ["DATABASE_URL"] }));
    expect(section).toContain("standalone Coolify Postgres");
    expect(section).toContain("Import backup");
    expect(section).toContain("DB_UUID=<target.coolify.databaseUuid>");
    expect(section).toContain("/imports/uploads");
    expect(section).toContain('\\"source\\":\\"upload\\"');
    expect(section).not.toMatch(/\bscp\b|\bssh\b|docker exec/);
    expect(section).not.toMatch(/Bearer [^$]/);
  });
});
