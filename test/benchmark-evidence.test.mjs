import { expect, it } from "vitest";
import artifacts from "../docs/spikes/artifacts-0.9.json" with { type: "json" };
import results from "../docs/spikes/postgres-0.9.json" with { type: "json" };
import apps from "../scripts/benchmark/apps.json" with { type: "json" };
import { expectedRoots, offlineMatches, review } from "../scripts/benchmark/postgres.mjs";

it("records the pinned SWC failure and a positive control on the restricted builder", () => {
  const app = apps.find((a) => a.repo === artifacts.repo);
  expect(artifacts.sha).toBe(app.sha);
  expect(artifacts.network).toContain("allowlisted HTTPS proxy");
  expect(artifacts.rows).toEqual([
    {
      variant: "restricted",
      nodeUseEnvProxy: false,
      requested: true,
      build: 1,
      diagnostics: [{ stage: "build", artifact: "swc", cause: "network" }],
    },
    { variant: "approved", nodeUseEnvProxy: true, requested: true, build: 0, diagnostics: [] },
  ]);
});

it("separates the native Prisma engine control from the engine-free demo", () => {
  expect(artifacts.prisma).toEqual({
    fixture: "test/fixtures/next-prisma",
    version: "6.12.0",
    rows: [
      {
        network: "none",
        build: 1,
        diagnostics: [{ artifact: "prisma-engine", stage: "generate", cause: "network" }],
      },
      { network: "approved", build: 0, diagnostics: [] },
    ],
  });
});

it("checks each 0.9 PostgreSQL result against its reviewed profile, including skips", () => {
  expect(JSON.stringify([results, artifacts])).not.toMatch(
    /postgres(?:ql)?:\/\/|pk_test_|[0-9a-f]{48}|\/tmp\/|Bearer |private-value|https?:\/\//i,
  );
  expect(results.network).toContain("isolated PostgreSQL");
  expect(results.rows).toHaveLength(apps.length);
  for (const app of apps) {
    const row = results.rows.find((r) => r.repo === app.repo);
    expect(row.sha).toBe(app.sha);
    const profile = review(app);
    if (profile.blocked) {
      expect(row).toEqual({ repo: app.repo, sha: app.sha, ...profile });
      continue;
    }
    expect(offlineMatches(profile, row.offline)).toBe(true);
    expect(row.steps).toMatchObject({ init: 0, plan: 0, build: 0, migrationBuild: 0 });
    expect(row.failed).toBeUndefined();
    expect(row.postgres.failed).toBeUndefined();
    expect(expectedRoots(profile)).toContain(row.postgres.root);
    expect(row.postgres).toMatchObject({
      verified: true,
      ready: true,
      cleanup: true,
      data: true,
      redirectOK: true,
      errors: [],
      migrations: profile.count,
      operation: profile.table ?? "readiness",
      expectedRoot: expectedRoots(profile),
      expectedRedirect: profile.redirect ?? null,
      status: profile.status,
      path: profile.path,
    });
  }
  expect(results.verified).toBe(6);
  expect(results.rows.filter((row) => row.postgres?.verified)).toHaveLength(6);
});
