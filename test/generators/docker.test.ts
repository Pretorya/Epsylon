import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  COMPOSE_RELATIVE_PATH,
  DOCKERFILE_RELATIVE_PATH,
  generateCompose,
  generateDockerFiles,
  generateDockerfile,
} from "../../src/generators/docker.js";
import { type ManifestV1, manifestV1Schema } from "../../src/manifest/schema.js";

const snapshots = join(dirname(fileURLToPath(import.meta.url)), "snapshots");

describe("docker generators", () => {
  it("matches the pnpm + postgres snapshots", () => {
    const files = generateDockerFiles(sampleManifest());
    expect(files.map((file) => file.relativePath)).toEqual([
      DOCKERFILE_RELATIVE_PATH,
      COMPOSE_RELATIVE_PATH,
    ]);
    expect(files[0]?.contents).toBe(readFileSync(join(snapshots, "Dockerfile.pnpm"), "utf8"));
    expect(files[1]?.contents).toBe(
      readFileSync(join(snapshots, "docker-compose.postgres.yml"), "utf8"),
    );
  });

  it("omits postgres when it was not detected", () => {
    const manifest = sampleManifest({
      stack: { framework: "nextjs", nextVersion: "15.2.0", packageManager: "npm" },
      database: { postgres: { detected: false, hints: { envVarNames: [] } } },
      environment: { variables: [] },
    });
    expect(generateDockerfile(manifest)).toBe(
      readFileSync(join(snapshots, "Dockerfile.npm"), "utf8"),
    );
    expect(generateCompose(manifest)).toBe(
      readFileSync(join(snapshots, "docker-compose.app-only.yml"), "utf8"),
    );
  });

  it("selects the install command for each package manager", () => {
    const dockerfile = (packageManager: ManifestV1["stack"]["packageManager"]) =>
      generateDockerfile(
        sampleManifest({
          stack: { framework: "nextjs", nextVersion: "15.0.0", packageManager },
        }),
      );

    expect(dockerfile("yarn")).toContain("yarn install --frozen-lockfile");
    expect(dockerfile("yarn")).toContain("COPY package.json yarn.lock ./");
    expect(dockerfile("bun")).toContain("COPY --from=oven/bun:1.2-alpine /usr/local/bin/bun");
    expect(dockerfile("bun")).toContain("bun install --frozen-lockfile");
    expect(dockerfile("unknown")).toContain("RUN npm install\n");
    expect(dockerfile("unknown")).not.toContain("stack.nextVersion is null");
    expect(
      generateDockerfile(
        sampleManifest({
          stack: { framework: "nextjs", nextVersion: null, packageManager: "pnpm" },
        }),
      ),
    ).toContain("stack.nextVersion is null");
  });

  it("keeps secrets as Compose references", () => {
    const manifest = sampleManifest({
      environment: {
        variables: [
          { name: "DATABASE_URL", required: true, secret: true },
          { name: "POSTGRES_URL", required: false, secret: true },
          { name: "API_TOKEN", required: true, secret: true },
          { name: "NEXT_PUBLIC_APP_URL", required: false, secret: false },
        ],
      },
    });
    const files = generateDockerFiles(manifest);
    const dockerfile = files[0]?.contents ?? "";
    const compose = files[1]?.contents ?? "";

    expect(dockerfile).not.toMatch(/PASSWORD|SECRET|TOKEN|DATABASE_URL|postgres:\/\//);
    expect(compose).toContain(`DATABASE_URL: \${DATABASE_URL}`);
    expect(compose).toContain(`POSTGRES_URL: \${POSTGRES_URL}`);
    expect(compose).toContain(`API_TOKEN: \${API_TOKEN}`);
    expect(compose).toContain(`POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}`);
    expect(compose).not.toMatch(/postgres:\/\/[^$\s]+:[^$\s]+@/);
    expect(compose).not.toMatch(/\b(hunter2|changeme|s3cret|password123)\b/i);

    for (const line of compose.split("\n")) {
      const assignment = line.match(/^\s*([A-Z0-9_]+):\s*(.+)$/);
      if (assignment === null) {
        continue;
      }
      const key = assignment[1];
      const value = assignment[2];
      if (key === undefined || value === undefined) {
        continue;
      }
      if (/PASSWORD|SECRET|TOKEN|DATABASE_URL|_URL$/.test(key)) {
        expect(value).toBe(`\${${key}}`);
      }
    }

    const document = parse(compose) as {
      services: { postgres: { ports?: unknown }; app: { environment: Record<string, string> } };
    };
    expect(document.services.postgres.ports).toBeUndefined();
    expect(document.services.app.environment.DATABASE_URL).toBe(`\${DATABASE_URL}`);
  });
});

function sampleManifest(overrides?: {
  stack?: ManifestV1["stack"];
  database?: ManifestV1["database"];
  environment?: ManifestV1["environment"];
}): ManifestV1 {
  return manifestV1Schema.parse({
    schemaVersion: 1,
    project: { name: "demo", root: "." },
    stack: overrides?.stack ?? {
      framework: "nextjs",
      nextVersion: "15.1.0",
      packageManager: "pnpm",
    },
    database: overrides?.database ?? {
      postgres: { detected: true, hints: { envVarNames: ["DATABASE_URL"] } },
    },
    environment: overrides?.environment ?? {
      variables: [
        { name: "DATABASE_URL", required: true, secret: true },
        { name: "NEXT_PUBLIC_APP_URL", required: false, secret: false },
      ],
    },
    compliance: { hosting: { region: null } },
    vercel: {
      projectDetected: true,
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
