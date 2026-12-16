import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { manifestHost } from "../src/manifest/host.js";
import { type ManifestV1, manifestV1Schema } from "../src/manifest/schema.js";
import { CoolifyTarget } from "../src/targets/coolify/index.js";
import { createTarget } from "../src/targets/create.js";
import { DokployTarget } from "../src/targets/dokploy/index.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

/** The only file that may import every host, relative to `src/` (ADR-0012). */
const FACTORY = "targets/create.ts";
const HOST_DIRECTORIES = ["targets/coolify/", "targets/dokploy/"];

function sourceFiles(): { path: string; text: string }[] {
  return readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts"))
    .map((name) => ({
      path: name.split(sep).join("/"),
      text: readFileSync(join(SRC, name), "utf8"),
    }));
}

describe("host neutrality (ADR-0012)", () => {
  it.each(HOST_DIRECTORIES)("lets only the factory import %s", (host) => {
    const offenders = sourceFiles()
      .filter(({ path }) => path !== FACTORY && !path.startsWith(host))
      .filter(({ path, text }) =>
        [...text.matchAll(/from "(\.[^"]+)"/g)].some(([, specifier = ""]) =>
          relative(SRC, resolve(SRC, dirname(path), specifier))
            .split(sep)
            .join("/")
            .startsWith(host),
        ),
      )
      .map(({ path }) => path);
    expect(offenders).toEqual([]);
  });

  it("keeps commands and rules away from a host's own manifest block", () => {
    const offenders = sourceFiles()
      .filter(({ path }) => path.startsWith("commands/") || path.startsWith("rules/"))
      .filter(({ text }) => /manifest\.target\./.test(text))
      .map(({ path }) => path);
    expect(offenders).toEqual([]);
  });

  it("creates the target of the manifest's host", () => {
    const manifest = manifestWith({ apiUrl: null, teamSlug: null, applicationUuid: null });
    expect(createTarget(manifest)).toBeInstanceOf(CoolifyTarget);
    manifest.target = { dokploy: { apiUrl: null, composeId: null } };
    expect(createTarget(manifest)).toBeInstanceOf(DokployTarget);
  });

  it("reads the saved ids and the backup, or null", () => {
    expect(
      manifestHost(manifestWith({ apiUrl: null, teamSlug: null, applicationUuid: null })),
    ).toMatchObject({
      id: "coolify",
      label: "Coolify",
      applicationId: null,
      databaseId: null,
      backup: null,
    });
    expect(
      manifestHost(
        manifestWith({
          apiUrl: null,
          teamSlug: null,
          applicationUuid: "app00000000000000000001",
          databaseUuid: "db00000000000000000000001",
          backup: { storage: "scaleway", schedule: "0 3 * * *", retentionDays: 7 },
        }),
      ),
    ).toMatchObject({
      applicationId: "app00000000000000000001",
      databaseId: "db00000000000000000000001",
      backup: { storage: "scaleway", schedule: "0 3 * * *" },
    });
  });
});

function manifestWith(coolify: ManifestV1["target"]["coolify"]): ManifestV1 {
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
    target: { coolify },
  });
}
