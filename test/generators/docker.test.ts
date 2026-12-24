import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  buildTimeVariables,
  COMPOSE_RELATIVE_PATH,
  DOCKERFILE_RELATIVE_PATH,
  generateCompose,
  generateDockerFiles,
  generateDockerfile,
  LOCAL_COMPOSE_RELATIVE_PATH,
} from "../../src/generators/docker.js";
import { type ManifestV1, manifestV1Schema } from "../../src/manifest/schema.js";

const snapshots = join(dirname(fileURLToPath(import.meta.url)), "snapshots");

describe("docker generators", () => {
  it("matches the pnpm + postgres snapshots", () => {
    const files = generateDockerFiles(sampleManifest());
    expect(files.map((file) => file.relativePath)).toEqual([
      DOCKERFILE_RELATIVE_PATH,
      COMPOSE_RELATIVE_PATH,
      LOCAL_COMPOSE_RELATIVE_PATH,
    ]);
    expect(files[0]?.contents).toBe(readFileSync(join(snapshots, "Dockerfile.pnpm"), "utf8"));
    // Postgres is a standalone Coolify database (ADR-0011): the main file has the app only.
    expect(files[1]?.contents).toBe(
      readFileSync(join(snapshots, "docker-compose.postgres.yml"), "utf8"),
    );
    expect(files[1]?.contents).not.toContain("  postgres:");
    expect(files[2]?.contents).toBe(
      readFileSync(join(snapshots, "docker-compose.local.yml"), "utf8"),
    );
  });

  it("passes only non-secret NEXT_PUBLIC_* variables as build arguments", () => {
    const manifest = sampleManifest({
      environment: {
        variables: [
          { name: "DATABASE_URL", required: true, secret: true },
          { name: "NEXT_PUBLIC_SITE_URL", required: true, secret: false },
          { name: "NEXT_PUBLIC_STRIPE_KEY", required: true, secret: true },
          { name: "PUBLIC_NOT_NEXT", required: false, secret: false },
        ],
      },
    });
    expect(buildTimeVariables(manifest)).toEqual(["NEXT_PUBLIC_SITE_URL"]);

    const dockerfile = generateDockerfile(manifest);
    expect(dockerfile).toContain("ARG NEXT_PUBLIC_SITE_URL\n");
    expect(dockerfile).not.toContain("ARG NEXT_PUBLIC_STRIPE_KEY");
    expect(dockerfile.indexOf("ARG NEXT_PUBLIC_SITE_URL")).toBeLessThan(
      dockerfile.indexOf("pnpm run build"),
    );
    expect(dockerfile.indexOf("ARG NEXT_PUBLIC_SITE_URL")).toBeGreaterThan(
      dockerfile.indexOf("FROM base AS builder"),
    );

    const compose = parse(generateCompose(manifest)) as {
      services: {
        app: { build: { args?: Record<string, string> }; environment: Record<string, string> };
      };
    };
    // A Compose interpolation, written literally.
    const interpolation = ["$", "{NEXT_PUBLIC_SITE_URL}"].join("");
    expect(compose.services.app.build.args).toEqual({ NEXT_PUBLIC_SITE_URL: interpolation });
    expect(Object.keys(compose.services.app.environment)).toContain("NEXT_PUBLIC_STRIPE_KEY");
  });

  it("adds no build arguments without NEXT_PUBLIC_* variables", () => {
    const manifest = sampleManifest({
      environment: { variables: [{ name: "DATABASE_URL", required: true, secret: true }] },
    });
    expect(generateDockerfile(manifest)).not.toContain("ARG ");
    expect(generateCompose(manifest)).not.toContain("args:");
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
    expect(dockerfile("bun")).toContain("COPY --from=oven/bun:1-alpine /usr/local/bin/bun");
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

  it("uses the versions and install files of the manifest (#193)", () => {
    const manifest = sampleManifest({
      stack: {
        framework: "nextjs",
        nextVersion: "15.1.0",
        packageManager: "pnpm",
        packageManagerVersion: "10",
        nodeVersion: "24",
        installFiles: ["patches", "pnpm-workspace.yaml"],
      },
    });
    expect(generateDockerfile(manifest)).toBe(
      readFileSync(join(snapshots, "Dockerfile.pnpm-versions"), "utf8"),
    );
  });

  it.each<[string, Partial<ManifestV1["stack"]>, string, number]>([
    ["Bun", { packageManager: "bun", packageManagerVersion: "1.3.5" }, "oven/bun:1.3.5-alpine", 2],
    [
      "Yarn",
      { packageManager: "yarn", packageManagerVersion: "4.12.0" },
      "RUN corepack enable && corepack prepare yarn@4.12.0 --activate\n",
      2,
    ],
    [
      "npm",
      { packageManager: "npm", packageManagerVersion: "11" },
      "RUN npm install -g npm@11\n",
      2,
    ],
    // The Node.js image has neither Corepack nor Yarn from version 25 on.
    [
      "Yarn on Node.js 26",
      { packageManager: "yarn", nodeVersion: "26" },
      "RUN npm install -g corepack && corepack enable\n",
      2,
    ],
    [
      "pnpm on Node.js 26",
      { packageManager: "pnpm", nodeVersion: "26" },
      "RUN npm install -g pnpm\n",
      2,
    ],
  ])("installs %s the same way in both stages (#193)", (_name, stack, line, count) => {
    const dockerfile = generateDockerfile(
      sampleManifest({
        stack: { framework: "nextjs", nextVersion: "16.0.0", packageManager: "pnpm", ...stack },
      }),
    );
    expect(dockerfile.split(line)).toHaveLength(count + 1);
    expect(dockerfile).toContain(`FROM node:${stack.nodeVersion ?? "22"}-alpine AS base`);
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
    const local = files[2]?.contents ?? "";

    expect(dockerfile).not.toMatch(/PASSWORD|SECRET|TOKEN|DATABASE_URL|postgres:\/\//);
    expect(compose).toContain(`DATABASE_URL: \${DATABASE_URL}`);
    expect(compose).toContain(`POSTGRES_URL: \${POSTGRES_URL}`);
    expect(compose).toContain(`API_TOKEN: \${API_TOKEN}`);
    expect(local).toContain(`POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}`);
    expect(local).not.toMatch(/postgres:\/\/[^$\s]+:[^$\s]+@/);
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
      services: { postgres?: unknown; app: { environment: Record<string, string> } };
    };
    expect(document.services.postgres).toBeUndefined();
    expect(document.services.app.environment.DATABASE_URL).toBe(`\${DATABASE_URL}`);
    const localDocument = parse(local) as { services: { postgres: { ports?: unknown } } };
    expect(localDocument.services.postgres.ports).toBeUndefined();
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
