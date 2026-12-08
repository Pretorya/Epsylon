import { describe, expect, it } from "vitest";
import { cutoverSection } from "../../src/generators/cutover.js";
import { type ManifestV1, manifestV1Schema } from "../../src/manifest/schema.js";

function manifest(options: {
  postgres?: boolean;
  crons?: boolean;
  redirects?: boolean;
  blocking?: boolean;
}): ManifestV1 {
  return manifestV1Schema.parse({
    schemaVersion: 1,
    project: { name: "demo", root: "." },
    stack: { framework: "nextjs", nextVersion: "15.1.0", packageManager: "pnpm" },
    database: { postgres: { detected: options.postgres ?? false, hints: { envVarNames: [] } } },
    environment: { variables: [] },
    compliance: { hosting: { region: null } },
    vercel: {
      projectDetected: true,
      crons: options.crons ? [{ path: "/api/cron", schedule: "0 5 * * *" }] : [],
      edge: { edgeRoutes: [], middleware: false },
      images: { usesNextImage: false },
      cache: { isrSignals: [], unstableCache: false },
      vendorServices: options.blocking ? [{ package: "@vercel/blob", impact: "blocking" }] : [],
      routing: {
        redirects: options.redirects ? [{ source: "/old", destination: "/new" }] : [],
        headers: [],
      },
    },
    target: { coolify: { apiUrl: null, teamSlug: null, applicationUuid: null } },
  });
}

function titles(section: string): string[] {
  return [...section.matchAll(/^\d+\. \*\*(.+?)\*\*/gm)].map((match) => match[1] ?? "");
}

describe("cutoverSection", () => {
  it("keeps the core steps for a plain app", () => {
    const section = cutoverSection(manifest({}));
    expect(section.startsWith("Epsylon does not change DNS.")).toBe(true);
    expect(titles(section)).toEqual([
      "Lower the DNS TTL a day ahead.",
      "Test on the Coolify hostname.",
      "Attach the production domain in Coolify.",
      "Switch DNS.",
      "Verify.",
      "Keep Vercel up for a while.",
      "Raise the TTL again.",
    ]);
    expect(section).toContain("epsylon status --probe <production hostname>");
    expect(section).toContain("Leave out `--wait` this time");
    expect(section).toContain("To roll back, point DNS at Vercel again; the Vercel deployment");
    expect(section).not.toContain("cron");
  });

  it("adds the blocking, routing, data and cron steps in order when they apply", () => {
    const section = cutoverSection(
      manifest({ postgres: true, crons: true, redirects: true, blocking: true }),
    );
    expect(titles(section)).toEqual([
      "Replace the blocking services first.",
      "Lower the DNS TTL a day ahead.",
      "Test on the Coolify hostname.",
      "Check the routing.",
      "Freeze writes and copy the data.",
      "Attach the production domain in Coolify.",
      "Switch DNS.",
      "Verify.",
      "Move the crons.",
      "Keep Vercel up for a while.",
      "Raise the TTL again.",
    ]);
    expect(section).toContain("`@vercel/blob` must be gone");
    expect(section).toContain("pause them in Coolify");
    expect(section).toContain("keep it read-only");
    expect(section).toContain("Data written on Coolify since the switch is not on Vercel");
  });
});
