import { describe, expect, it } from "vitest";
import { type ManifestV1, manifestV1Schema } from "../../src/manifest/schema.js";
import { rulesForHost } from "../../src/rules/host-text.js";
import { loadBundledRules } from "../../src/rules/load.js";

function manifest(target: ManifestV1["target"]): ManifestV1 {
  return manifestV1Schema.parse({
    schemaVersion: 1,
    project: { name: "shop", root: "." },
    stack: { framework: "nextjs", nextVersion: "16.0.0", packageManager: "pnpm" },
    database: { postgres: { detected: false, hints: { envVarNames: [] } } },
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
    target,
  });
}

describe("rulesForHost (#166)", () => {
  it.each([
    [
      "Coolify",
      { coolify: { apiUrl: null, teamSlug: null, applicationUuid: null } },
      "target.coolify.backup (storage, schedule, retentionDays)",
      "Dokploy",
    ],
    [
      "Dokploy",
      { dokploy: { apiUrl: null, composeId: null } },
      "target.dokploy.backup (destinationId, schedule, keepLast)",
      "Coolify",
    ],
  ])("names %s and its backup keys, and leaves no placeholder", (label, target, backup, other) => {
    const texts = rulesForHost(loadBundledRules(), manifest(target))
      .flatMap(({ description, remediation }) => [description, remediation])
      .join("\n");
    expect(texts).toContain(`Keep the ${label} Postgres private`);
    expect(texts).toContain(backup);
    expect(texts).not.toContain(other);
    expect(texts).not.toMatch(/[{}]/);
  });
});
