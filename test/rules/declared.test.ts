import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { coolifyBlock } from "../../src/manifest/host.js";
import { type ManifestV1, manifestV1Schema } from "../../src/manifest/schema.js";
import {
  backupsEu,
  dataVolumesIdentified,
  encryptionAtRest,
  evaluateDeclaredRules,
  hostingRegionEu,
  loadBundledRules,
  logRetentionBounded,
  type RuleDefinition,
} from "../../src/rules/index.js";

const rules = new Map(loadBundledRules().map((definition) => [definition.id, definition]));

function rule(id: RuleDefinition["id"]): RuleDefinition {
  const found = rules.get(id);
  if (found === undefined) {
    throw new Error(`missing rule ${id}`);
  }
  return found;
}

describe("declared evaluators", () => {
  it("hosting-region-eu: null is unverifiable and a non-EU code fails", () => {
    const definition = rule("hosting-region-eu");
    const missing = hostingRegionEu(definition, input(manifestWith({ hosting: { region: null } })));
    expect(missing).toMatchObject({
      id: "hosting-region-eu",
      outcome: "unverifiable",
      evidence: "declared",
      severity: "error",
    });
    expect(missing.remediation).toBe(definition.remediation);

    const unitedStates = hostingRegionEu(
      definition,
      input(manifestWith({ hosting: { region: "US" } })),
    );
    expect(unitedStates).toMatchObject({ outcome: "fail", evidence: "declared" });
    expect(unitedStates.message).toContain("US");

    const france = hostingRegionEu(definition, input(manifestWith({ hosting: { region: "FR" } })));
    expect(france).toMatchObject({ outcome: "pass", evidence: "declared" });
    expect(france.remediation).toBeUndefined();
  });

  it("backups-eu: an omitted destination is unverifiable and must be in the EU", () => {
    const definition = rule("backups-eu");
    expect(backupsEu(definition, input(manifestWith({ hosting: { region: null } }))).outcome).toBe(
      "unverifiable",
    );
    expect(
      backupsEu(
        definition,
        input(manifestWith({ hosting: { region: "FR" }, backup: { destinationRegion: null } })),
      ).outcome,
    ).toBe("unverifiable");
    expect(
      backupsEu(
        definition,
        input(
          manifestWith({ hosting: { region: null }, backup: { destinationRegion: "us-east-1" } }),
        ),
      ),
    ).toMatchObject({ outcome: "fail", evidence: "declared" });
    expect(
      backupsEu(
        definition,
        input(
          manifestWith({
            hosting: { region: null },
            backup: { destinationRegion: "eu-central-1" },
          }),
        ),
      ).outcome,
    ).toBe("pass");
    expect(
      backupsEu(
        definition,
        input(manifestWith({ hosting: { region: null }, backup: { destinationRegion: "FR" } })),
      ).outcome,
    ).toBe("pass");
  });

  it("backups-eu: a backup kept by deploy makes a pass mixed (ADR-0011)", () => {
    const definition = rule("backups-eu");
    const managed = (destinationRegion: string | null) => {
      const manifest = manifestWith({ hosting: { region: "FR" }, backup: { destinationRegion } });
      coolifyBlock(manifest).backup = {
        storage: "scw-fr",
        schedule: "0 3 * * *",
        retentionDays: 30,
      };
      return manifest;
    };

    const declared = backupsEu(
      definition,
      input(manifestWith({ hosting: { region: "FR" }, backup: { destinationRegion: "FR" } })),
    );
    expect(declared).toMatchObject({ outcome: "pass", evidence: "declared" });
    expect(declared.message).toContain("declared");

    const mixed = backupsEu(definition, input(managed("FR")));
    expect(mixed).toMatchObject({ outcome: "pass", evidence: "mixed" });
    expect(mixed.message).toContain("scw-fr");
    expect(mixed).not.toHaveProperty("remediation");

    // deploy refuses these, so the managed block does not upgrade them.
    expect(backupsEu(definition, input(managed("us-east-1")))).toMatchObject({
      outcome: "fail",
      evidence: "declared",
    });
    const missing = backupsEu(definition, input(managed(null)));
    expect(missing).toMatchObject({ outcome: "unverifiable", evidence: "declared" });
    expect(missing.message).toContain("deploy refuses to sync the schedule");
    expect(missing.remediation).toContain("target.coolify.backup");
  });

  it("log-retention-bounded: null retention is unverifiable and a number passes", () => {
    const definition = rule("log-retention-bounded");
    expect(
      logRetentionBounded(definition, input(manifestWith({ hosting: { region: null } }))).outcome,
    ).toBe("unverifiable");
    expect(
      logRetentionBounded(
        definition,
        input(manifestWith({ hosting: { region: null }, logging: { retentionDays: null } })),
      ),
    ).toMatchObject({ outcome: "unverifiable", evidence: "declared", severity: "info" });
    expect(
      logRetentionBounded(
        definition,
        input(manifestWith({ hosting: { region: null }, logging: { retentionDays: 30 } })),
      ),
    ).toMatchObject({ outcome: "pass", evidence: "declared" });
    expect(
      logRetentionBounded(
        definition,
        input(manifestWith({ hosting: { region: null }, logging: { retentionDays: 0 } })),
      ).outcome,
    ).toBe("pass");
  });

  it("encryption-at-rest is unverifiable until compliance.encryption.atRest is declared", () => {
    const definition = rule("encryption-at-rest");
    for (const compliance of [
      { hosting: { region: "FR" } },
      { hosting: { region: "FR" }, encryption: { atRest: null } },
    ] satisfies ManifestV1["compliance"][]) {
      const result = encryptionAtRest(definition, input(manifestWith(compliance)));
      expect(result).toMatchObject({
        id: "encryption-at-rest",
        outcome: "unverifiable",
        evidence: "declared",
        severity: "warning",
        message: "compliance.encryption.atRest is not set.",
      });
      expect(result.remediation).toContain("compliance.encryption.atRest");
    }
  });

  it("encryption-at-rest fails on none and passes on a declared method", () => {
    const definition = rule("encryption-at-rest");
    const declared = (atRest: "provider" | "host" | "application" | "none") =>
      encryptionAtRest(
        definition,
        input(manifestWith({ hosting: { region: "FR" }, encryption: { atRest } })),
      );

    const none = declared("none");
    expect(none).toMatchObject({ outcome: "fail", evidence: "declared" });
    expect(none.remediation).toContain("compliance.encryption.atRest");

    expect(declared("provider")).toMatchObject({
      outcome: "pass",
      message: "Data volumes are declared as encrypted at rest by the hosting provider.",
    });
    expect(declared("host").message).toContain("the server's disk encryption");
    expect(declared("application").message).toContain("the application");
    expect(declared("application").remediation).toBeUndefined();
  });

  it("data-volumes-identified uses mixed evidence", () => {
    const definition = rule("data-volumes-identified");
    const missing = dataVolumesIdentified(definition, input(sampleManifest(), emptyDir()));
    expect(missing).toMatchObject({
      outcome: "unverifiable",
      evidence: "mixed",
      remediation: "Run epsylon plan.",
    });

    const named = dataVolumesIdentified(
      definition,
      input(
        sampleManifest(),
        compose(
          "services:\n  postgres:\n    image: postgres:16-alpine\n    volumes:\n      - postgres-data:/var/lib/postgresql/data\nvolumes:\n  postgres-data:\n",
        ),
      ),
    );
    expect(named).toMatchObject({ outcome: "pass", evidence: "mixed" });
    expect(named.message).toContain("postgres-data");

    const bind = dataVolumesIdentified(
      definition,
      input(
        sampleManifest(),
        compose(
          "services:\n  postgres:\n    image: postgres:16-alpine\n    volumes:\n      - ./data:/var/lib/postgresql/data\n",
        ),
      ),
    );
    expect(bind).toMatchObject({ outcome: "fail", evidence: "mixed" });

    const appOnlyCompose = compose("services:\n  app:\n    image: node:22-alpine\n");
    // Postgres detected, not in the Compose file: its data is in the Coolify database (ADR-0011).
    const managed = dataVolumesIdentified(definition, input(sampleManifest(), appOnlyCompose));
    expect(managed).toMatchObject({ outcome: "pass", evidence: "mixed" });
    expect(managed.message).toContain("standalone Coolify database");

    const withoutPostgres = sampleManifest();
    withoutPostgres.database.postgres.detected = false;
    const appOnly = dataVolumesIdentified(definition, input(withoutPostgres, appOnlyCompose));
    expect(appOnly).toMatchObject({ outcome: "not_applicable", evidence: "mixed" });
  });

  it("evaluates every declared or mixed ADR-0006 rule", () => {
    const results = evaluateDeclaredRules(loadBundledRules(), input(sampleManifest(), emptyDir()));
    expect(results.map((result) => result.id)).toEqual([
      "data-volumes-identified",
      "encryption-at-rest",
      "backups-eu",
      "hosting-region-eu",
      "log-retention-bounded",
    ]);
    expect(
      results.every((result) => result.evidence === "declared" || result.evidence === "mixed"),
    ).toBe(true);
  });
});

function input(manifest: ManifestV1, cwd = emptyDir()) {
  return { cwd, manifest };
}

function emptyDir(): string {
  return mkdtempSync(join(tmpdir(), "epsylon-declared-"));
}

function compose(text: string): string {
  const cwd = emptyDir();
  mkdirSync(join(cwd, ".epsylon"));
  writeFileSync(join(cwd, ".epsylon/docker-compose.yml"), text, "utf8");
  return cwd;
}

function manifestWith(compliance: ManifestV1["compliance"]): ManifestV1 {
  const manifest = sampleManifest();
  manifest.compliance = compliance;
  return manifestV1Schema.parse(manifest);
}

function sampleManifest(): ManifestV1 {
  return manifestV1Schema.parse({
    schemaVersion: 1,
    project: { name: "demo", root: "." },
    stack: { framework: "nextjs", nextVersion: "15.1.0", packageManager: "pnpm" },
    database: { postgres: { detected: true, hints: { envVarNames: ["DATABASE_URL"] } } },
    environment: { variables: [] },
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
