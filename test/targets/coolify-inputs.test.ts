import { describe, expect, it } from "vitest";
import { type ManifestV1, manifestV1Schema } from "../../src/manifest/schema.js";
import { coolifyApiRoot } from "../../src/targets/coolify/index.js";
import {
  COOLIFY_DOMAIN,
  COOLIFY_NAMES,
  collectServiceEnv,
  gitRepositoryForCoolify,
  PRIVATE_KEY_ENV,
  requireGitSource,
  selectUuid,
} from "../../src/targets/coolify/inputs.js";
import { DeployPrerequisiteError } from "../../src/targets/errors.js";
import {
  GIT_REPOSITORY_ENV,
  gitRepositoryForDeployKey,
  gitRepositoryUrlForCreate,
  normalizeGitRepository,
  plainHttpWarning,
  publicHttpsUrl,
} from "../../src/targets/inputs.js";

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

describe("plain http warning", () => {
  it("warns for http to another machine only, without changing the URL", () => {
    expect(plainHttpWarning("http://203.0.113.7:8000", COOLIFY_NAMES)).toContain(
      "http://203.0.113.7:8000",
    );
    expect(plainHttpWarning("http://coolify.example.com/api/v1", COOLIFY_NAMES)).toContain(
      "clear text",
    );
    for (const url of [
      "https://coolify.example.com",
      "http://localhost:8000",
      "http://127.0.0.1:8000",
      "http://[::1]:8000",
      "not a url",
    ]) {
      expect(plainHttpWarning(url, COOLIFY_NAMES)).toBeNull();
    }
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

  it("builds the SSH clone URL for the deploy-key route", () => {
    for (const input of [
      "https://github.com/Pretorya/epsylon-dogfood-app",
      "https://github.com/Pretorya/epsylon-dogfood-app.git",
      "https://github.com/https://github.com/Pretorya/epsylon-dogfood-app.git",
      "Pretorya/epsylon-dogfood-app",
    ]) {
      expect(gitRepositoryForDeployKey(input, PRIVATE_KEY_ENV)).toBe(
        "git@github.com:Pretorya/epsylon-dogfood-app.git",
      );
    }
    expect(gitRepositoryForDeployKey("git@gitlab.example.com:team/app.git", PRIVATE_KEY_ENV)).toBe(
      "git@gitlab.example.com:team/app.git",
    );
    expect(
      gitRepositoryForDeployKey("ssh://git@gitea.example.com:2222/team/app.git", PRIVATE_KEY_ENV),
    ).toBe("ssh://git@gitea.example.com:2222/team/app.git");
    expect(() =>
      gitRepositoryForDeployKey("https://gitlab.example.com/team/app.git", PRIVATE_KEY_ENV),
    ).toThrow(DeployPrerequisiteError);
    expect(() =>
      gitRepositoryForDeployKey("https://github.com/only-owner", PRIVATE_KEY_ENV),
    ).toThrow(DeployPrerequisiteError);
  });

  it("uses the SSH form for create and update when a key uuid is set", () => {
    expect(
      requireGitSource({
        [GIT_REPOSITORY_ENV]: "https://github.com/Pretorya/epsylon-dogfood-app.git",
        EPSYLON_GIT_BRANCH: "main",
        COOLIFY_PRIVATE_KEY_UUID: " key-1 ",
      }),
    ).toEqual({
      repository: "git@github.com:Pretorya/epsylon-dogfood-app.git",
      createRepository: "git@github.com:Pretorya/epsylon-dogfood-app.git",
      branch: "main",
      privateKeyUuid: "key-1",
    });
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
    expect(publicHttpsUrl("app.example.com", COOLIFY_DOMAIN)).toBe("https://app.example.com");
    expect(publicHttpsUrl("http://app.example.com", COOLIFY_DOMAIN)).toBe(
      "https://app.example.com",
    );
    expect(publicHttpsUrl("https://app.example.com", COOLIFY_DOMAIN)).toBe(
      "https://app.example.com",
    );
  });

  it("rejects a path", () => {
    expect(() => publicHttpsUrl("app.example.com/admin", COOLIFY_DOMAIN)).toThrow(
      DeployPrerequisiteError,
    );
    expect(() => publicHttpsUrl("https://app.example.com/admin", COOLIFY_DOMAIN)).toThrow(
      DeployPrerequisiteError,
    );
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

  it("leaves the connection variables to deploy when Postgres was detected (ADR-0011)", () => {
    const manifest = sampleManifest();
    manifest.database.postgres.detected = true;
    manifest.database.postgres.hints.envVarNames = ["DATABASE_URL", "POSTGRES_URL", "PGHOST"];
    manifest.environment.variables.push(
      { name: "DATABASE_URL", required: true, secret: true },
      { name: "POSTGRES_URL", required: true, secret: true },
    );
    // Required in the manifest, but deploy sets them: not missing, not collected.
    const envs = collectServiceEnv(manifest, { API_TOKEN: "hunter2" });
    expect(envs.map((env) => env.key)).toEqual(["API_TOKEN"]);
    expect(envs.map((env) => env.key)).not.toContain("POSTGRES_PASSWORD");

    expect(() =>
      collectServiceEnv(manifest, { API_TOKEN: "hunter2", DATABASE_URL: "postgres://x" }),
    ).toThrow(/DATABASE_URL is set in the environment or --env-file/);
    expect(() =>
      collectServiceEnv(manifest, { API_TOKEN: "hunter2", PGHOST: "db", POSTGRES_URL: "u" }),
    ).toThrow(/PGHOST, POSTGRES_URL are set/);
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
