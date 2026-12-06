import { describe, expect, it } from "vitest";
import { type ManifestV1, manifestV1Schema } from "../../src/manifest/schema.js";
import { coolifyApiRoot, publicHttpsUrl } from "../../src/targets/coolify/index.js";
import {
  collectServiceEnv,
  GIT_REPOSITORY_ENV,
  gitRepositoryForCoolify,
  gitRepositoryUrlForCreate,
  normalizeGitRepository,
  requireGitSource,
  selectUuid,
} from "../../src/targets/coolify/inputs.js";
import { DeployPrerequisiteError } from "../../src/targets/errors.js";

describe("Coolify API root", () => {
  it("appends /api/v1 to an origin", () => {
    expect(coolifyApiRoot("https://coolify.example.com")).toBe(
      "https://coolify.example.com/api/v1",
    );
    expect(coolifyApiRoot("https://coolify.example.com/")).toBe(
      "https://coolify.example.com/api/v1",
    );
  });

  it("does not double a URL that already ends in /api/v1", () => {
    expect(coolifyApiRoot("https://coolify.example.com/api/v1")).toBe(
      "https://coolify.example.com/api/v1",
    );
    expect(coolifyApiRoot("https://coolify.example.com/api/v1/")).toBe(
      "https://coolify.example.com/api/v1",
    );
  });

  it("rejects credentials in the API URL", () => {
    expect(() => coolifyApiRoot("https://user:pass@coolify.example.com")).toThrow(
      DeployPrerequisiteError,
    );
  });
});

describe("git repository URL", () => {
  it("removes a duplicated github.com https prefix", () => {
    expect(
      normalizeGitRepository(
        "https://github.com/https://github.com/Pretorya/epsylon-dogfood-app.git",
      ),
    ).toBe("https://github.com/Pretorya/epsylon-dogfood-app.git");
  });

  it("slugifies github.com HTTPS URLs for Coolify", () => {
    expect(gitRepositoryForCoolify("https://github.com/Pretorya/epsylon-dogfood-app.git")).toBe(
      "Pretorya/epsylon-dogfood-app",
    );
  });

  it("keeps a clone URL for create and reads a bare owner/repo as github.com", () => {
    expect(gitRepositoryUrlForCreate("https://github.com/Pretorya/epsylon-dogfood-app.git")).toBe(
      "https://github.com/Pretorya/epsylon-dogfood-app.git",
    );
    expect(gitRepositoryUrlForCreate("Pretorya/epsylon-dogfood-app")).toBe(
      "https://github.com/Pretorya/epsylon-dogfood-app",
    );
    expect(gitRepositoryUrlForCreate("https://gitlab.example.com/team/app.git")).toBe(
      "https://gitlab.example.com/team/app.git",
    );
    expect(
      gitRepositoryUrlForCreate(
        "https://github.com/https://github.com/Pretorya/epsylon-dogfood-app",
      ),
    ).toBe("https://github.com/Pretorya/epsylon-dogfood-app");
  });

  it("passes requireGitSource through normalization and slugification", () => {
    const source = requireGitSource({
      [GIT_REPOSITORY_ENV]:
        "https://github.com/https://github.com/Pretorya/epsylon-dogfood-app.git",
      EPSYLON_GIT_BRANCH: "main",
    });
    expect(source.repository).toBe("Pretorya/epsylon-dogfood-app");
    expect(source.createRepository).toBe("https://github.com/Pretorya/epsylon-dogfood-app.git");
    expect(source.branch).toBe("main");
  });
});

describe("public HTTPS URL", () => {
  it("adds https to a bare hostname and upgrades http", () => {
    expect(publicHttpsUrl("app.example.com")).toBe("https://app.example.com");
    expect(publicHttpsUrl("http://app.example.com")).toBe("https://app.example.com");
    expect(publicHttpsUrl("https://app.example.com")).toBe("https://app.example.com");
  });

  it("rejects a path", () => {
    expect(() => publicHttpsUrl("app.example.com/admin")).toThrow(DeployPrerequisiteError);
    expect(() => publicHttpsUrl("https://app.example.com/admin")).toThrow(DeployPrerequisiteError);
  });
});

describe("deploy inputs", () => {
  it("omits the API token and optional unset names, and locks secrets", () => {
    const manifest = sampleManifest();
    const envs = collectServiceEnv(manifest, {
      COOLIFY_TOKEN: "super-secret-token",
      API_TOKEN: "hunter2",
    });
    expect(envs).toEqual([{ key: "API_TOKEN", value: "hunter2", is_shown_once: true }]);
  });

  it("requires POSTGRES_PASSWORD when Postgres was detected and the manifest omitted it", () => {
    const manifest = sampleManifest();
    manifest.database.postgres.detected = true;
    expect(() => collectServiceEnv(manifest, { API_TOKEN: "hunter2" })).toThrow(
      /POSTGRES_PASSWORD/,
    );
    const envs = collectServiceEnv(manifest, {
      API_TOKEN: "hunter2",
      POSTGRES_PASSWORD: "db-secret",
    });
    expect(envs).toContainEqual({
      key: "POSTGRES_PASSWORD",
      value: "db-secret",
      is_shown_once: true,
    });
  });

  it("asks for an override when the token can see several projects", () => {
    const projects = [
      { uuid: "a", name: "one" },
      { uuid: "b", name: "two" },
    ];
    expect(() => selectUuid(projects, undefined, "project", "COOLIFY_PROJECT_UUID")).toThrow(
      /COOLIFY_PROJECT_UUID/,
    );
    expect(selectUuid(projects, "b", "project", "COOLIFY_PROJECT_UUID")).toBe("b");
  });
});

function sampleManifest(): ManifestV1 {
  return manifestV1Schema.parse({
    schemaVersion: 1,
    project: { name: "demo", root: "." },
    stack: { framework: "nextjs", nextVersion: "15.1.0", packageManager: "pnpm" },
    database: { postgres: { detected: false, hints: { envVarNames: [] } } },
    environment: {
      variables: [
        { name: "COOLIFY_TOKEN", required: true, secret: true },
        { name: "API_TOKEN", required: true, secret: true },
        { name: "NEXT_PUBLIC_SITE", required: false, secret: false },
      ],
    },
    compliance: { hosting: { region: "FR" } },
    vercel: {
      projectDetected: false,
      crons: [],
      edge: { edgeRoutes: [], middleware: false },
      images: { usesNextImage: false },
      cache: { isrSignals: [], unstableCache: false },
      vendorServices: [],
      routing: { redirects: [], headers: [] },
    },
    target: {
      coolify: {
        apiUrl: "https://manifest.example.com",
        teamSlug: "ignored-team",
        applicationUuid: null,
      },
    },
  });
}
