import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runDeploy } from "../src/commands/deploy.js";
import { MANIFEST_MISSING } from "../src/commands/plan.js";
import type { ProbeDependencies } from "../src/commands/probe.js";
import { writeManifestFile } from "../src/manifest/document.js";
import { coolifyBlock } from "../src/manifest/host.js";
import { type ManifestV1, manifestV1Schema } from "../src/manifest/schema.js";
import { buildProgram } from "../src/program.js";
import { CoolifyTarget } from "../src/targets/coolify/index.js";
import { DEPLOY_FAILED, DEPLOY_PREREQUISITE } from "../src/targets/errors.js";
import {
  diagnosticCases,
  fakeHealth,
  healthFlags,
  invalidHealthOptions,
  sensitiveLog,
} from "./deploy-health.js";
import { coolifyFailure, nestedFailure } from "./fixtures/deployment-failures.js";

const SERVICE = "123e4567-e89b-12d3-a456-426614174000";
const TOKEN = "super-secret-token";
const SECRET = "hunter2";
const REPOSITORY = "example/demo";
const REPOSITORY_ENV = "https://github.com/example/demo.git";
const BRANCH = "main";
const DEPLOYMENT = "dep7k2m9q4x8w1z5";

const COMPOSE = `services:
  app:
    build:
      context: .
      dockerfile: .epsylon/Dockerfile
    ports:
      - "3000:3000"
    restart: unless-stopped
`;

interface Recorded {
  url: string;
  method: string;
  authorization: string | null;
  body: unknown;
}

afterEach(() => {
  process.exitCode = undefined;
});

describe("epsylon deploy", () => {
  it.each([true, false])(
    "explains Coolify failures without echoing provider content (json=%s)",
    async (json) => {
      for (const nested of [true, false]) {
        const cwd = writeProject(sampleManifest());
        const { fetch } = recordedFetch((call) => {
          if (nested && call.method === "POST") return { status: 422, json: nestedFailure };
          if (call.url.endsWith(`/deployments/${DEPLOYMENT}`)) return { json: coolifyFailure };
          return happyPath()(call);
        });
        const result = await deploy(cwd, baseEnv(), fetch, json, { wait: true });
        expect(result.code).toBe(1);
        if (json) expect(JSON.parse(result.stdout).errors[0].code).toBe(DEPLOY_FAILED);
        const output = result.stdout + result.stderr;
        expect(output).toContain(nested ? "prisma generate" : "commit the lockfile");
        expect(output).not.toMatch(/synthetic-|postgres:|hunter2|super-secret-token/);
      }
    },
  );

  it("previews dotenv names only and rejects wait flags or missing inputs before any API call", async () => {
    const cwd = writeProject(sampleManifest());
    const { fetch, calls } = recordedFetch(happyPath());
    for (const flags of [{ wait: true }, { timeout: "10" }, {}]) {
      const failed = await deploy(
        cwd,
        flags.wait || flags.timeout ? baseEnv() : baseEnv({ API_TOKEN: "" }),
        fetch,
        true,
        {
          dryRun: true,
          ...flags,
        },
      );
      expect(failed.code).toBe(1);
      expect(failed.stdout).toContain(flags.wait || flags.timeout ? "--dry-run" : "API_TOKEN");
      expect(JSON.parse(failed.stdout).errors[0].code).toBe(DEPLOY_PREREQUISITE);
    }
    expect(calls).toEqual([]);
    const auth = await deploy(cwd, baseEnv({ COOLIFY_TOKEN: "" }), fetch, true, { dryRun: true });
    expect(auth.code).toBe(1);
    expect(auth.stdout).toContain("COOLIFY_TOKEN");
    expect(calls).toEqual([]);
    const path = join(cwd, ".env");
    writeFileSync(path, "API_TOKEN=synthetic-secret\n");
    const result = await deploy(cwd, baseEnv({ API_TOKEN: undefined }), fetch, false, {
      dryRun: true,
      envFile: path,
      takeOverDomain: true,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("API_TOKEN");
    expect(result.stdout).toContain("Override requested");
    expect(result.stdout + result.stderr).not.toContain("synthetic-secret");
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET"]);
  });

  it("reports a missing manifest from the CLI", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "epsylon-deploy-"));
    const { stdout, stderr, exitCode } = await runCli("deploy", "--cwd", cwd);
    expect(stdout).toBe("");
    expect(stderr).toContain("epsylon init");
    expect(exitCode).toBe(1);

    const json = await runCli("deploy", "--cwd", cwd, "--json");
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toMatchObject({
      schemaVersion: 1,
      command: "deploy",
      status: "error",
      errors: [{ code: MANIFEST_MISSING }],
    });
  });

  it("returns DEPLOY_PREREQUISITE when the token or the compose file is missing", async () => {
    const cwd = writeProject(sampleManifest());
    const missingToken = await deploy(
      cwd,
      { COOLIFY_DOMAIN: "app.example.com" },
      failingFetch(),
      true,
    );
    expect(missingToken.code).toBe(1);
    expect(missingToken.stderr).toBe("");
    expect(JSON.parse(missingToken.stdout).errors[0].code).toBe(DEPLOY_PREREQUISITE);
    expect(missingToken.stdout).toContain("COOLIFY_TOKEN");

    const bare = mkdtempSync(join(tmpdir(), "epsylon-deploy-"));
    writeManifestFile(join(bare, "epsylon.yaml"), sampleManifest());
    const missingCompose = await deploy(bare, baseEnv(), failingFetch());
    expect(missingCompose.code).toBe(1);
    expect(missingCompose.stderr).toContain("docker-compose.yml");
    expect(missingCompose.stderr).toContain("epsylon plan");

    mkdirSync(join(bare, ".epsylon"));
    writeFileSync(join(bare, ".epsylon/docker-compose.yml"), COMPOSE);
    const missingDockerfile = await deploy(bare, baseEnv(), failingFetch());
    expect(missingDockerfile.code).toBe(1);
    expect(missingDockerfile.stderr).toContain("Dockerfile");
  });

  it("keeps the Coolify base at the clone root for a workspace app", async () => {
    const manifest = sampleManifest();
    manifest.project.root = "apps/web";
    const cwd = writeProject(manifest);
    const stale = await deploy(cwd, baseEnv(), failingFetch());
    expect(stale.code).toBe(1);
    expect(stale.stderr).toContain("apps/web/.epsylon/Dockerfile");
    expect((await runCli("plan", "--cwd", cwd)).exitCode).toBe(0);
    const { fetch, calls } = recordedFetch(happyPath());
    expect((await deploy(cwd, baseEnv(), fetch)).code).toBe(0);
    expect(calls.find((call) => call.method === "POST")?.body).toMatchObject({
      base_directory: "/",
      docker_compose_location: "/apps/web/.epsylon/docker-compose.yml",
    });
  });

  it("creates a service, locks secrets, and writes only applicationUuid", async () => {
    const cwd = writeProject(sampleManifest());
    const before = readFileSync(join(cwd, "epsylon.yaml"), "utf8");
    const { fetch, calls } = recordedFetch(happyPath());
    const result = await deploy(cwd, baseEnv(), fetch);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(`Created Coolify application ${SERVICE}.`);
    expect(result.stdout).toContain("Public URL: https://app.example.com");
    expect(result.stdout).toContain("Saved target.coolify.applicationUuid in epsylon.yaml.");
    expect(result.stdout).not.toContain(TOKEN);
    expect(result.stdout).not.toContain(SECRET);
    const after = readFileSync(join(cwd, "epsylon.yaml"), "utf8");
    expect(after).toBe(before.replace("applicationUuid: null", `applicationUuid: ${SERVICE}`));
    expect(after).not.toContain(TOKEN);
    expect(after).not.toContain(SECRET);

    const post = calls.find((call) => call.method === "POST");
    expect(post?.url).toBe("https://manifest.example.com/api/v1/applications/public");
    expect(post?.authorization).toBe(`Bearer ${TOKEN}`);
    const body = post?.body as {
      project_uuid: string;
      server_uuid: string;
      environment_name: string;
      git_repository: string;
      git_branch: string;
      build_pack: string;
      base_directory: string;
      docker_compose_location: string;
      autogenerate_domain: boolean;
      docker_compose_domains: { name: string; domain: string }[];
    };
    expect(body.project_uuid).toBe("proj-1");
    expect(body.server_uuid).toBe("srv-1");
    expect(body.environment_name).toBe("production");
    // Create accepts only a URL; Coolify turns a github.com URL into owner/repo itself.
    expect(body.git_repository).toBe(REPOSITORY_ENV);
    expect(body.git_branch).toBe(BRANCH);
    expect(body.build_pack).toBe("dockercompose");
    expect(body.base_directory).toBe("/");
    expect(body.docker_compose_location).toBe("/.epsylon/docker-compose.yml");
    expect(body).not.toHaveProperty("instant_deploy");
    expect(body.autogenerate_domain).toBe(false);
    expect(body.docker_compose_domains).toEqual([
      { name: "app", domain: "https://app.example.com" },
    ]);
    expect(JSON.stringify(body)).not.toContain("docker_compose_raw");
    expect(JSON.stringify(body)).not.toContain("ignored-team");
    expect(JSON.stringify(body)).not.toContain(SECRET);
    expect(calls.some((call) => call.url.includes("/services"))).toBe(false);

    const bulk = calls.find((call) => call.url.endsWith("/envs/bulk"));
    expect(bulk?.url).toBe(`https://manifest.example.com/api/v1/applications/${SERVICE}/envs/bulk`);
    expect(bulk?.body).toEqual({
      data: [{ key: "API_TOKEN", value: SECRET, is_shown_once: true }],
    });
    expect(calls.some((call) => call.method === "PATCH" && !call.url.endsWith("/envs/bulk"))).toBe(
      false,
    );
  });

  it("saves the new service uuid when env upload fails after create", async () => {
    const cwd = writeProject(sampleManifest());
    const before = readFileSync(join(cwd, "epsylon.yaml"), "utf8");
    const { fetch } = recordedFetch((call) => {
      if (call.url.endsWith("/envs/bulk")) {
        return { status: 422, json: { message: "env rejected" } };
      }
      return happyPath()(call);
    });
    const result = await deploy(cwd, baseEnv(), fetch, true);
    expect(result.code).toBe(1);
    const envelope = JSON.parse(result.stdout) as { errors: { code: string; message: string }[] };
    expect(envelope.errors[0]?.code).toBe(DEPLOY_FAILED);
    expect(envelope.errors[0]?.message).toContain(SERVICE);
    expect(envelope.errors[0]?.message).toContain("Saved target.coolify.applicationUuid");
    expect(result.stdout).not.toContain(SECRET);
    const after = readFileSync(join(cwd, "epsylon.yaml"), "utf8");
    expect(after).toBe(before.replace("applicationUuid: null", `applicationUuid: ${SERVICE}`));
    expect(after).not.toContain(SECRET);
  });

  it("saves a Coolify alphanumeric application id", async () => {
    const coolifyId = "ndrsba3nwxlorqdryd1vqu10";
    const cwd = writeProject(sampleManifest());
    const before = readFileSync(join(cwd, "epsylon.yaml"), "utf8");
    const { fetch } = recordedFetch((call) => {
      if (call.method === "POST" && call.url.endsWith("/applications/public")) {
        return { status: 201, json: { uuid: coolifyId } };
      }
      return happyPath()(call);
    });
    const result = await deploy(cwd, baseEnv(), fetch);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`Created Coolify application ${coolifyId}.`);
    const after = readFileSync(join(cwd, "epsylon.yaml"), "utf8");
    expect(after).toBe(before.replace("applicationUuid: null", `applicationUuid: ${coolifyId}`));
  });

  it("leaves the manifest untouched when Coolify returns a too-short id", async () => {
    const cwd = writeProject(sampleManifest());
    const before = readFileSync(join(cwd, "epsylon.yaml"), "utf8");
    const { fetch } = recordedFetch((call) => {
      if (call.method === "POST" && call.url.endsWith("/applications/public")) {
        return { status: 201, json: { uuid: "og888os" } };
      }
      return happyPath()(call);
    });
    const result = await deploy(cwd, baseEnv(), fetch);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("og888os");
    expect(result.stderr).toContain("was not saved");
    expect(result.stderr).not.toContain(SECRET);
    expect(readFileSync(join(cwd, "epsylon.yaml"), "utf8")).toBe(before);
  });

  describe("domain already used by another resource (409)", () => {
    const conflict = {
      status: 409,
      json: {
        message: "Domain conflicts detected. Use force_domain_override=true to proceed.",
        warning: "Using the same domain for multiple resources can cause routing conflicts.",
        conflicts: [
          {
            domain: "app.example.com",
            resource_name: "old-dogfood",
            resource_uuid: "svg06wty5jjopcsdtjactbcn",
            resource_type: "application",
            message: "Domain app.example.com is already in use by application 'old-dogfood'",
          },
        ],
      },
    };
    const conflictOnce = () => {
      let attempts = 0;
      return (call: Recorded) => {
        if (call.method === "POST" && call.url.endsWith("/applications/public")) {
          attempts++;
          return attempts === 1 ? conflict : { status: 201, json: { uuid: SERVICE } };
        }
        return happyPath()(call);
      };
    };

    it("stops without forcing and names the other resource", async () => {
      const cwd = writeProject(sampleManifest());
      const before = readFileSync(join(cwd, "epsylon.yaml"), "utf8");
      const { fetch, calls } = recordedFetch(conflictOnce());
      const result = await deploy(cwd, baseEnv(), fetch, true);
      expect(result.code).toBe(1);
      const error = JSON.parse(result.stdout).errors[0] as { code: string; message: string };
      expect(error.code).toBe(DEPLOY_PREREQUISITE);
      expect(error.message).toContain(
        "https://app.example.com is already used: Domain app.example.com is already in use by application 'old-dogfood'.",
      );
      expect(error.message).toContain("--take-over-domain");
      const posts = calls.filter((call) => call.url.endsWith("/applications/public"));
      expect(posts).toHaveLength(1);
      expect(posts[0]?.body).not.toHaveProperty("force_domain_override");
      expect(calls.some((call) => call.url.includes("/deploy?uuid="))).toBe(false);
      expect(readFileSync(join(cwd, "epsylon.yaml"), "utf8")).toBe(before);
    });

    it("forces with --take-over-domain and warns about the other resource", async () => {
      const cwd = writeProject(sampleManifest());
      const { fetch, calls } = recordedFetch(conflictOnce());
      const result = await deploy(cwd, baseEnv(), fetch, false, { takeOverDomain: true });
      expect(result.code).toBe(0);
      const posts = calls.filter((call) => call.url.endsWith("/applications/public"));
      expect(posts).toHaveLength(2);
      expect(posts[0]?.body).not.toHaveProperty("force_domain_override");
      expect(posts[1]?.body).toMatchObject({ force_domain_override: true });
      expect(result.stderr).toContain(
        "Warning: Domain app.example.com is already in use by application 'old-dogfood'. Coolify routes the hostname to both",
      );

      const json = await deploy(
        writeProject(sampleManifest()),
        baseEnv(),
        recordedFetch(conflictOnce()).fetch,
        true,
        {
          takeOverDomain: true,
        },
      );
      expect(JSON.parse(json.stdout).data.domainConflicts).toEqual([
        "Domain app.example.com is already in use by application 'old-dogfood'",
      ]);
    });

    it("applies the same rule when an update attaches the hostname", async () => {
      const manifest = sampleManifest();
      coolifyBlock(manifest).applicationUuid = SERVICE;
      const { fetch, calls } = recordedFetch((call) => {
        if (call.method === "PATCH" && call.url.endsWith(`/applications/${SERVICE}`)) {
          return conflict;
        }
        return happyPath({ domains: [] })(call);
      });
      const result = await deploy(writeProject(manifest), baseEnv(), fetch, true);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout).errors[0].code).toBe(DEPLOY_PREREQUISITE);
      expect(calls.some((call) => call.url.includes("/deploy?uuid="))).toBe(false);
    });
  });

  it("lets the manifest API URL win over COOLIFY_URL", async () => {
    const cwd = writeProject(sampleManifest());
    const { fetch, calls } = recordedFetch(happyPath());
    const result = await deploy(
      cwd,
      baseEnv({ COOLIFY_URL: "https://env.example.com/api/v1" }),
      fetch,
    );
    expect(result.code).toBe(0);
    expect(calls[0]?.url).toBe("https://manifest.example.com/api/v1/projects");
  });

  it("uses COOLIFY_URL when the manifest URL is null and does not double /api/v1", async () => {
    const manifest = sampleManifest();
    coolifyBlock(manifest).apiUrl = null;
    const cwd = writeProject(manifest);
    const { fetch, calls } = recordedFetch(happyPath());
    const result = await deploy(
      cwd,
      baseEnv({ COOLIFY_URL: "https://env.example.com/api/v1/" }),
      fetch,
    );
    expect(result.code).toBe(0);
    expect(calls[0]?.url).toBe("https://env.example.com/api/v1/projects");
  });

  it("stops when several projects are visible and no override is set", async () => {
    const cwd = writeProject(sampleManifest());
    const { fetch, calls } = recordedFetch(
      happyPath({
        projects: [
          { uuid: "proj-1", name: "one" },
          { uuid: "proj-2", name: "two" },
        ],
      }),
    );
    const result = await deploy(cwd, baseEnv(), fetch);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("COOLIFY_PROJECT_UUID");
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("uses COOLIFY_PROJECT_UUID when several projects are visible", async () => {
    const cwd = writeProject(sampleManifest());
    const { fetch, calls } = recordedFetch(
      happyPath({
        projects: [
          { uuid: "proj-1", name: "one" },
          { uuid: "proj-2", name: "two" },
        ],
      }),
    );
    const result = await deploy(cwd, baseEnv({ COOLIFY_PROJECT_UUID: "proj-2" }), fetch);
    expect(result.code).toBe(0);
    const post = calls.find((call) => call.method === "POST");
    expect(post).toBeDefined();
    expect((post?.body as { project_uuid: string } | undefined)?.project_uuid).toBe("proj-2");
  });

  it("updates an existing service and skips the URL when Coolify already has it", async () => {
    const manifest = sampleManifest();
    coolifyBlock(manifest).applicationUuid = SERVICE;
    const cwd = writeProject(manifest);
    const before = readFileSync(join(cwd, "epsylon.yaml"), "utf8");
    const { fetch, calls } = recordedFetch(happyPath({ domains: ["https://app.example.com"] }));
    const result = await deploy(cwd, baseEnv(), fetch);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`Updated Coolify application ${SERVICE}.`);
    expect(result.stdout).not.toContain("Saved target.coolify.applicationUuid");
    expect(readFileSync(join(cwd, "epsylon.yaml"), "utf8")).toBe(before);
    expect(calls.some((call) => call.url.endsWith("/applications/public"))).toBe(false);
    const patches = calls.filter(
      (call) => call.method === "PATCH" && !call.url.endsWith("/envs/bulk"),
    );
    expect(patches).toHaveLength(1);
    expect(patches[0]?.url).toBe(`https://manifest.example.com/api/v1/applications/${SERVICE}`);
    expect(patches[0]?.body).not.toHaveProperty("docker_compose_domains");
    expect(patches[0]?.body).not.toHaveProperty("docker_compose_raw");
    expect(patches[0]?.body).toMatchObject({
      git_repository: REPOSITORY,
      git_branch: BRANCH,
      build_pack: "dockercompose",
      base_directory: "/",
      docker_compose_location: "/.epsylon/docker-compose.yml",
    });
    expect(patches[0]?.body).not.toHaveProperty("instant_deploy");
    expect(calls.some((call) => call.url.endsWith("/envs/bulk"))).toBe(true);
    expect(result.stdout).toContain(`Started Coolify deployment ${DEPLOYMENT}.`);
  });

  it("attaches the URL on update when the hostname is not already present", async () => {
    const manifest = sampleManifest();
    coolifyBlock(manifest).applicationUuid = SERVICE;
    const cwd = writeProject(manifest);
    const { fetch, calls } = recordedFetch(happyPath({ domains: [] }));
    const result = await deploy(cwd, baseEnv({ COOLIFY_DOMAIN: "http://app.example.com" }), fetch);
    expect(result.code).toBe(0);
    const patches = calls.filter(
      (call) => call.method === "PATCH" && !call.url.endsWith("/envs/bulk"),
    );
    expect(patches).toHaveLength(1);
    expect(patches[0]?.body).toMatchObject({
      docker_compose_domains: [{ name: "app", domain: "https://app.example.com" }],
    });
  });

  it("updates without the domain while Coolify has not loaded the compose file yet", async () => {
    const manifest = sampleManifest();
    coolifyBlock(manifest).applicationUuid = SERVICE;
    const cwd = writeProject(manifest);
    const notLoaded = {
      status: 422,
      json: {
        message: "Validation failed.",
        errors: {
          docker_compose_domains: [
            "Cannot set docker_compose_domains without docker_compose_raw. Reload the compose file from the git repository first.",
          ],
        },
      },
    };
    const { fetch, calls } = recordedFetch((call) => {
      const isUpdate = call.method === "PATCH" && call.url.endsWith(`/applications/${SERVICE}`);
      if (isUpdate && (call.body as Record<string, unknown>).docker_compose_domains !== undefined) {
        return notLoaded;
      }
      return happyPath({ domains: [] })(call);
    });
    const result = await deploy(cwd, baseEnv(), fetch, true);
    expect(result.code).toBe(0);
    const patches = calls.filter(
      (call) => call.method === "PATCH" && call.url.endsWith(`/applications/${SERVICE}`),
    );
    expect(patches).toHaveLength(2);
    expect(patches[0]?.body).toHaveProperty("docker_compose_domains");
    expect(patches[1]?.body).not.toHaveProperty("docker_compose_domains");
    expect(calls.some((call) => call.url.includes("/deploy?uuid="))).toBe(true);
    expect(JSON.parse(result.stdout).data.domains).toEqual([]);
  });

  it("does not retry an update for another validation error", async () => {
    const manifest = sampleManifest();
    coolifyBlock(manifest).applicationUuid = SERVICE;
    const cwd = writeProject(manifest);
    const { fetch, calls } = recordedFetch((call) => {
      if (call.method === "PATCH" && call.url.endsWith(`/applications/${SERVICE}`)) {
        return {
          status: 422,
          json: { message: "Validation failed.", errors: { git_branch: ["Bad."] } },
        };
      }
      return happyPath({ domains: [] })(call);
    });
    const result = await deploy(cwd, baseEnv(), fetch, true);
    expect(result.code).toBe(1);
    expect(
      calls.filter(
        (call) => call.method === "PATCH" && call.url.endsWith(`/applications/${SERVICE}`),
      ),
    ).toHaveLength(1);
    expect(JSON.parse(result.stdout).errors[0].message).toContain("Check git_branch.");
    expect(result.stdout).not.toContain("Bad.");
  });

  it("treats a hostname without a scheme as already attached", async () => {
    const manifest = sampleManifest();
    coolifyBlock(manifest).applicationUuid = SERVICE;
    const cwd = writeProject(manifest);
    const { fetch, calls } = recordedFetch(happyPath({ domains: ["app.example.com"] }));
    await deploy(cwd, baseEnv(), fetch);
    const patches = calls.filter(
      (call) => call.method === "PATCH" && !call.url.endsWith("/envs/bulk"),
    );
    expect(patches).toHaveLength(1);
  });

  describe("--env-file", () => {
    function envFileIn(cwd: string, text: string): string {
      const path = join(cwd, ".env.production");
      writeFileSync(path, text);
      return path;
    }

    it("takes declared values from the file, ignores other names, and never prints values", async () => {
      const cwd = writeProject(sampleManifest());
      const path = envFileIn(
        cwd,
        `API_TOKEN="${SECRET}"\nNEXT_PUBLIC_SITE=https://shop.example\nCOOLIFY_URL=https://evil.example\nUNRELATED=x\n`,
      );
      const env = baseEnv();
      delete env.API_TOKEN;
      const { fetch, calls } = recordedFetch(happyPath());
      const result = await deploy(cwd, env, fetch, true, { envFile: path });
      expect(result.code).toBe(0);
      const bulk = calls.find((call) => call.url.endsWith("/envs/bulk"));
      expect(bulk?.body).toEqual({
        data: [
          { key: "API_TOKEN", value: SECRET, is_shown_once: true },
          { key: "NEXT_PUBLIC_SITE", value: "https://shop.example", is_shown_once: false },
        ],
      });
      expect(calls.every((call) => call.url.startsWith("https://manifest.example.com/"))).toBe(
        true,
      );
      const data = JSON.parse(result.stdout).data;
      expect(data.envFile).toEqual({
        path,
        used: ["API_TOKEN", "NEXT_PUBLIC_SITE"],
        ignored: ["COOLIFY_URL", "UNRELATED"],
        setByDeploy: [],
        trackedByGit: false,
      });
      expect(result.stderr).toContain("COOLIFY_URL, UNRELATED");
      expect(result.stdout + result.stderr).not.toContain(SECRET);
      expect(result.stdout + result.stderr).not.toContain("evil.example");
    });

    it("lets a value set in the environment win over the file", async () => {
      const cwd = writeProject(sampleManifest());
      const path = envFileIn(cwd, "API_TOKEN=from-file\n");
      const { fetch, calls } = recordedFetch(happyPath());
      expect((await deploy(cwd, baseEnv(), fetch, false, { envFile: path })).code).toBe(0);
      const bulk = calls.find((call) => call.url.endsWith("/envs/bulk"));
      expect(bulk?.body).toEqual({
        data: [{ key: "API_TOKEN", value: SECRET, is_shown_once: true }],
      });
    });

    it("stops before any call on a missing file or a malformed line", async () => {
      const cwd = writeProject(sampleManifest());
      const missing = recordedFetch(happyPath());
      const gone = await deploy(cwd, baseEnv(), missing.fetch, true, {
        envFile: join(cwd, "nope.env"),
      });
      expect(gone.code).toBe(1);
      expect(JSON.parse(gone.stdout).errors[0].message).toContain("Cannot read --env-file");
      expect(missing.calls).toHaveLength(0);

      const path = envFileIn(cwd, "API_TOKEN=ok\nthis line has no equals\n");
      const broken = recordedFetch(happyPath());
      const bad = await deploy(cwd, baseEnv(), broken.fetch, true, { envFile: path });
      expect(bad.code).toBe(1);
      expect(JSON.parse(bad.stdout).errors[0]).toMatchObject({
        code: DEPLOY_PREREQUISITE,
        message: `${path}:2: expected KEY=value.`,
      });
      expect(broken.calls).toHaveLength(0);
    });
  });

  describe("Vercel crons as scheduled tasks (ADR-0009)", () => {
    function cronManifest(schedule = "0 5 * * *"): ManifestV1 {
      const manifest = sampleManifest();
      manifest.vercel.crons = [{ path: "/api/cron", schedule }];
      return manifest;
    }

    it("creates the task after the deployment starts and reports it", async () => {
      const { fetch, calls } = recordedFetch(happyPath());
      const result = await deploy(writeProject(cronManifest()), baseEnv(), fetch, true);
      expect(result.code).toBe(0);
      const started = calls.findIndex((call) => call.url.includes("/deploy?uuid="));
      const created = calls.findIndex(
        (call) => call.method === "POST" && call.url.endsWith("/scheduled-tasks"),
      );
      expect(started).toBeGreaterThan(-1);
      expect(created).toBeGreaterThan(started);
      expect(calls[created]?.url).toBe(
        `https://manifest.example.com/api/v1/applications/${SERVICE}/scheduled-tasks`,
      );
      expect(calls[created]?.body).toEqual({
        name: "epsylon cron /api/cron",
        command: `wget -q -O /dev/null --header="Authorization: Bearer $CRON_SECRET" 'http://127.0.0.1:3000/api/cron'`,
        frequency: "0 5 * * *",
        container: "app",
        timeout: 300,
      });
      expect(JSON.parse(result.stdout).data.crons).toEqual({
        tasks: [
          {
            path: "/api/cron",
            schedule: "0 5 * * *",
            taskUuid: "task-cron",
            action: "created",
          },
        ],
        warnings: [],
      });
      expect(result.stderr).toBe("");
    });

    it("prints the change and warns when the server is not on UTC", async () => {
      const { fetch } = recordedFetch(happyPath({ timezone: "Europe/Paris" }));
      const result = await deploy(writeProject(cronManifest()), baseEnv(), fetch);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("Created scheduled task for cron /api/cron (0 5 * * *).");
      expect(result.stderr).toContain("Europe/Paris, not UTC");
    });

    it("stops before any call on a schedule Vercel would not accept", async () => {
      const { fetch, calls } = recordedFetch(happyPath());
      const result = await deploy(writeProject(cronManifest("@daily")), baseEnv(), fetch, true);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout).errors[0]).toMatchObject({ code: DEPLOY_PREREQUISITE });
      expect(calls).toHaveLength(0);
    });

    it("names the started deployment and keeps the new uuid when the sync fails", async () => {
      const cwd = writeProject(cronManifest());
      const { fetch } = recordedFetch((call) => {
        if (call.method === "POST" && call.url.endsWith("/scheduled-tasks")) {
          return { status: 500, json: { message: "Server Error" } };
        }
        return happyPath()(call);
      });
      const result = await deploy(cwd, baseEnv(), fetch, true);
      expect(result.code).toBe(1);
      const error = JSON.parse(result.stdout).errors[0] as { code: string; message: string };
      expect(error.code).toBe(DEPLOY_FAILED);
      expect(error.message).toContain(`Deployment ${DEPLOYMENT} started`);
      expect(error.message).toContain("Run epsylon deploy again");
      expect(readFileSync(join(cwd, "epsylon.yaml"), "utf8")).toContain(
        `applicationUuid: ${SERVICE}`,
      );
    });

    it("asks for the deploy ability on a 403", async () => {
      const manifest = cronManifest();
      coolifyBlock(manifest).applicationUuid = SERVICE;
      const { fetch } = recordedFetch((call) => {
        if (call.method === "POST" && call.url.endsWith("/scheduled-tasks")) {
          return { status: 403, json: { message: "Forbidden." } };
        }
        return happyPath()(call);
      });
      const result = await deploy(writeProject(manifest), baseEnv(), fetch, true);
      expect(result.code).toBe(1);
      const error = JSON.parse(result.stdout).errors[0] as { code: string; message: string };
      expect(error.code).toBe(DEPLOY_PREREQUISITE);
      expect(error.message).toContain("deploy ability");
    });
  });

  describe("deploy key (ADR-0007)", () => {
    const KEY = "key-uuid-1";
    const SSH = "git@github.com:example/demo.git";

    it("creates on the deploy-key route with the SSH URL and the key uuid", async () => {
      const cwd = writeProject(sampleManifest());
      const { fetch, calls } = recordedFetch(happyPath());
      const result = await deploy(cwd, baseEnv({ COOLIFY_PRIVATE_KEY_UUID: KEY }), fetch);
      expect(result.code).toBe(0);
      const post = calls.find(
        (call) => call.method === "POST" && call.url.includes("/applications/"),
      );
      expect(post?.url).toBe("https://manifest.example.com/api/v1/applications/private-deploy-key");
      expect(post?.body).toMatchObject({ private_key_uuid: KEY, git_repository: SSH });
      expect(calls.some((call) => call.url.endsWith("/applications/public"))).toBe(false);
      expect(readFileSync(join(cwd, "epsylon.yaml"), "utf8")).not.toContain(KEY);
      expect(result.stdout).not.toContain(KEY);
    });

    it("updates a key application with the SSH URL and never sends the key on PATCH", async () => {
      const manifest = sampleManifest();
      coolifyBlock(manifest).applicationUuid = SERVICE;
      const { fetch, calls } = recordedFetch(happyPath({ deployKey: true }));
      const result = await deploy(
        writeProject(manifest),
        baseEnv({ COOLIFY_PRIVATE_KEY_UUID: KEY }),
        fetch,
      );
      expect(result.code).toBe(0);
      const patch = calls.find(
        (call) => call.method === "PATCH" && call.url.endsWith(`/applications/${SERVICE}`),
      );
      expect(patch?.body).toMatchObject({ git_repository: SSH });
      expect(patch?.body).not.toHaveProperty("private_key_uuid");
    });

    it("maps an unknown key to DEPLOY_PREREQUISITE", async () => {
      const cwd = writeProject(sampleManifest());
      const { fetch } = recordedFetch((call) => {
        if (call.url.endsWith("/applications/private-deploy-key")) {
          return { status: 404, json: { message: "Private Key not found." } };
        }
        return happyPath()(call);
      });
      const result = await deploy(cwd, baseEnv({ COOLIFY_PRIVATE_KEY_UUID: KEY }), fetch, true);
      expect(result.code).toBe(1);
      const error = JSON.parse(result.stdout).errors[0] as { code: string; message: string };
      expect(error.code).toBe(DEPLOY_PREREQUISITE);
      expect(error.message).toContain(`COOLIFY_PRIVATE_KEY_UUID ${KEY} is not a private key`);
    });

    it("stops before PATCH when the run and the application disagree on the key", async () => {
      const manifest = sampleManifest();
      coolifyBlock(manifest).applicationUuid = SERVICE;

      const toKey = recordedFetch(happyPath({ deployKey: false }));
      const switching = await deploy(
        writeProject(manifest),
        baseEnv({ COOLIFY_PRIVATE_KEY_UUID: KEY }),
        toKey.fetch,
        true,
      );
      expect(switching.code).toBe(1);
      expect(JSON.parse(switching.stdout).errors[0].message).toContain(
        "cannot switch to a deploy key",
      );
      expect(toKey.calls.some((call) => call.method === "PATCH")).toBe(false);

      const withoutKey = recordedFetch(happyPath({ deployKey: true }));
      const missing = await deploy(writeProject(manifest), baseEnv(), withoutKey.fetch, true);
      expect(missing.code).toBe(1);
      expect(JSON.parse(missing.stdout).errors[0].message).toContain(
        "clones with a deploy key. Set COOLIFY_PRIVATE_KEY_UUID",
      );
      expect(withoutKey.calls.some((call) => call.method === "PATCH")).toBe(false);
    });

    it("refuses an HTTPS URL on another host before any call", async () => {
      const cwd = writeProject(sampleManifest());
      const result = await deploy(
        cwd,
        baseEnv({
          COOLIFY_PRIVATE_KEY_UUID: KEY,
          EPSYLON_GIT_REPOSITORY: "https://gitlab.example.com/team/app.git",
        }),
        failingFetch(),
        true,
      );
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout).errors[0]).toMatchObject({ code: DEPLOY_PREREQUISITE });
    });
  });

  it("returns DEPLOY_PREREQUISITE when the git repository or branch is missing", async () => {
    const cwd = writeProject(sampleManifest());
    const { fetch, calls } = recordedFetch(happyPath());
    const env = baseEnv();
    delete env.EPSYLON_GIT_REPOSITORY;
    delete env.EPSYLON_GIT_BRANCH;
    const result = await deploy(cwd, env, fetch);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("EPSYLON_GIT_REPOSITORY");
    expect(result.stderr).toContain("EPSYLON_GIT_BRANCH");
    expect(calls).toHaveLength(0);
  });

  it("returns DEPLOY_PREREQUISITE when the build context leaves the repository", async () => {
    const cwd = writeProject(sampleManifest());
    writeFileSync(
      join(cwd, ".epsylon/docker-compose.yml"),
      COMPOSE.replace("context: .", "context: .."),
    );
    const { fetch, calls } = recordedFetch(happyPath());
    const result = await deploy(cwd, baseEnv(), fetch);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('must be "."');
    expect(calls).toHaveLength(0);
  });

  it("creates an application when the saved uuid is not an application", async () => {
    const manifest = sampleManifest();
    coolifyBlock(manifest).applicationUuid = SERVICE;
    const cwd = writeProject(manifest);
    const before = readFileSync(join(cwd, "epsylon.yaml"), "utf8");
    const created = "123e4567-e89b-12d3-a456-426614174001";
    const { fetch, calls } = recordedFetch((call) => {
      if (call.method === "GET" && call.url.endsWith(`/applications/${SERVICE}`)) {
        return { status: 404, json: { message: "not found" } };
      }
      if (call.method === "POST" && call.url.endsWith("/applications/public")) {
        return { status: 201, json: { uuid: created } };
      }
      return happyPath()(call);
    });
    const result = await deploy(cwd, baseEnv(), fetch);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`Created Coolify application ${created}.`);
    expect(calls.some((call) => call.url.includes("/services"))).toBe(false);
    expect(readFileSync(join(cwd, "epsylon.yaml"), "utf8")).toBe(
      before.replace(`applicationUuid: ${SERVICE}`, `applicationUuid: ${created}`),
    );
  });

  it("returns DEPLOY_PREREQUISITE when a required value is missing and does not create", async () => {
    const cwd = writeProject(sampleManifest());
    const { fetch, calls } = recordedFetch(happyPath());
    const env = baseEnv();
    delete env.API_TOKEN;
    const result = await deploy(cwd, env, fetch);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("API_TOKEN");
    expect(result.stderr).not.toContain(SECRET);
    expect(calls).toHaveLength(0);
  });

  it("redacts the token from an API error", async () => {
    const cwd = writeProject(sampleManifest());
    const { fetch } = recordedFetch(() => ({
      status: 401,
      json: { message: `rejected ${TOKEN}` },
    }));
    const result = await deploy(cwd, baseEnv(), fetch, true);
    expect(result.code).toBe(1);
    const envelope = JSON.parse(result.stdout) as {
      errors: { code: string; message: string }[];
    };
    expect(envelope.errors[0]?.code).toBe(DEPLOY_FAILED);
    expect(envelope.errors[0]?.message).toContain("Coolify API 401");
    expect(envelope.errors[0]?.message).toContain("[redacted]");
    expect(result.stdout).not.toContain(TOKEN);
    expect(result.stderr).toBe("");
  });

  it("prints the JSON envelope without the secret", async () => {
    const cwd = writeProject(sampleManifest());
    const { fetch } = recordedFetch(happyPath());
    const result = await deploy(cwd, baseEnv(), fetch, true);
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toContain(SECRET);
    expect(result.stdout).not.toContain(TOKEN);
    expect(JSON.parse(result.stdout)).toEqual({
      schemaVersion: 1,
      command: "deploy",
      status: "success",
      data: {
        host: "coolify",
        serviceUuid: SERVICE,
        created: true,
        url: "https://app.example.com",
        domains: ["https://app.example.com"],
        deploymentUuid: DEPLOYMENT,
        domainConflicts: [],
        crons: { tasks: [], warnings: [] },
        database: null,
        backup: null,
      },
    });
  });

  it("warns on stderr when the Coolify URL is plain http, and still deploys", async () => {
    const manifest = sampleManifest();
    coolifyBlock(manifest).apiUrl = "http://203.0.113.7:8000";
    const cwd = writeProject(manifest);
    const { fetch } = recordedFetch(happyPath());
    const result = await deploy(cwd, baseEnv(), fetch, true);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("Warning: the Coolify URL http://203.0.113.7:8000");
    expect(JSON.parse(result.stdout).status).toBe("success");
    expect(result.stderr).not.toContain(TOKEN);
  });

  it("sends the variables before it starts the first deployment (#59)", async () => {
    const cwd = writeProject(sampleManifest());
    const { fetch, calls } = recordedFetch(happyPath());
    const result = await deploy(cwd, baseEnv(), fetch);
    expect(result.code).toBe(0);
    const writes = calls
      .filter((call) => call.method !== "GET")
      .map(
        (call) => `${call.method} ${call.url.replace("https://manifest.example.com/api/v1", "")}`,
      );
    expect(writes).toEqual([
      "POST /applications/public",
      `PATCH /applications/${SERVICE}/envs/bulk`,
      `POST /deploy?uuid=${SERVICE}`,
    ]);
    expect(result.stdout).toContain(`Started Coolify deployment ${DEPLOYMENT}.`);
  });

  it("sends the variables before it redeploys an existing application (#59)", async () => {
    const manifest = sampleManifest();
    coolifyBlock(manifest).applicationUuid = SERVICE;
    const cwd = writeProject(manifest);
    const { fetch, calls } = recordedFetch(happyPath());
    expect((await deploy(cwd, baseEnv(), fetch)).code).toBe(0);
    const writes = calls
      .filter((call) => call.method !== "GET")
      .map(
        (call) => `${call.method} ${call.url.replace("https://manifest.example.com/api/v1", "")}`,
      );
    expect(writes).toEqual([
      `PATCH /applications/${SERVICE}`,
      `PATCH /applications/${SERVICE}/envs/bulk`,
      `POST /deploy?uuid=${SERVICE}`,
    ]);
  });

  it("saves the new uuid when Coolify does not start the deployment", async () => {
    const cwd = writeProject(sampleManifest());
    const before = readFileSync(join(cwd, "epsylon.yaml"), "utf8");
    const { fetch } = recordedFetch((call) => {
      if (call.url.includes("/deploy?uuid=")) {
        return {
          json: {
            deployments: [
              { message: "Unauthorized to deploy this application.", resource_uuid: SERVICE },
            ],
          },
        };
      }
      return happyPath()(call);
    });
    const result = await deploy(cwd, baseEnv(), fetch, true);
    expect(result.code).toBe(1);
    const envelope = JSON.parse(result.stdout) as { errors: { code: string; message: string }[] };
    expect(envelope.errors[0]?.code).toBe(DEPLOY_FAILED);
    expect(envelope.errors[0]?.message).toContain(
      `Coolify did not start a deployment for ${SERVICE}: Unauthorized to deploy this application.`,
    );
    expect(readFileSync(join(cwd, "epsylon.yaml"), "utf8")).toBe(
      before.replace("applicationUuid: null", `applicationUuid: ${SERVICE}`),
    );
  });

  it("fails an update when the deploy answer has no entry for the application", async () => {
    const manifest = sampleManifest();
    coolifyBlock(manifest).applicationUuid = SERVICE;
    const cwd = writeProject(manifest);
    const { fetch } = recordedFetch((call) => {
      if (call.url.includes("/deploy?uuid=")) {
        return { json: { message: "No resources found." } };
      }
      return happyPath()(call);
    });
    const result = await deploy(cwd, baseEnv(), fetch);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `Coolify did not start a deployment for ${SERVICE}: no message`,
    );
  });

  it("uses the remaining budget for the configured path after a single Coolify deploy", async () => {
    const { fetch, calls } = recordedFetch(happyPath());
    const health = fakeHealth(503, 204);
    const result = await deploy(
      writeProject(sampleManifest()),
      baseEnv(),
      fetch,
      true,
      healthFlags,
      health.probe,
    );
    expect(result.code, result.stdout).toBe(0);
    expect(JSON.parse(result.stdout).data).toMatchObject({
      deploymentUuid: DEPLOYMENT,
      serviceUuid: SERVICE,
      wait: {
        deploymentStatus: "finished",
        probe: { url: "https://app.example.com/api/ready", status: 204 },
      },
      health: {
        outcome: "ready",
        attempts: 2,
        probe: { pointsToServer: true, expectedStatuses: [200, 204], ok: true },
      },
    });
    expect(health.calls).toEqual(
      [7000, 2000].map((timeout) => ({ hostname: "app.example.com", timeout, path: "/api/ready" })),
    );
    expect(calls.filter((c) => c.url.includes("/deploy?uuid="))).toHaveLength(1);
    expect(calls.some((c) => c.url.includes("/logs") || c.url === "https://app.example.com")).toBe(
      false,
    );
  });

  it.each(diagnosticCases)(
    "retains Coolify deployment success on HTTP 500 and diagnoses %s",
    async (log, stage, step) => {
      const { fetch, calls } = recordedFetch((call) =>
        call.url.includes("/logs?")
          ? { status: log === "denied" ? 403 : 200, json: { logs: `${sensitiveLog}\\n${log}` } }
          : happyPath()(call),
      );
      const health = fakeHealth(500);
      const result = await deploy(
        writeProject(sampleManifest()),
        baseEnv(),
        fetch,
        true,
        healthFlags,
        health.probe,
      );
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        status: "error",
        errors: [{ code: "PROBE_FAILED" }],
        data: {
          serviceUuid: SERVICE,
          deploymentUuid: DEPLOYMENT,
          wait: { deploymentStatus: "finished", probe: { status: 500 } },
          health: { outcome: "failed", attempts: 2, probe: { https: { status: 500 } } },
          diagnostic: {
            stage,
            evidence: expect.stringContaining("HTTP 500"),
            nextStep: expect.stringContaining(step),
            ...(log === "denied" ? { logs: "unavailable" } : {}),
          },
        },
      });
      expect(result.stdout + result.stderr).not.toMatch(
        /synthetic-|hunter2|super-secret-token|private-value|postgresql:|APP_SECRET/,
      );
      expect(calls.filter((c) => c.url.includes("/logs?")).map((c) => c.url)).toEqual([
        `https://manifest.example.com/api/v1/applications/${SERVICE}/logs?lines=100&service_name=app`,
      ]);
      expect(calls.filter((c) => c.url.includes("/deploy?uuid="))).toHaveLength(1);
    },
  );

  it("checks Coolify probe options before writes and never probes a failed deployment", async () => {
    const { fetch, calls } = recordedFetch((call) =>
      call.url.endsWith(`/deployments/${DEPLOYMENT}`)
        ? { json: coolifyFailure }
        : happyPath()(call),
    );
    const cwd = writeProject(sampleManifest());
    const health = fakeHealth();
    for (const flags of invalidHealthOptions) {
      const bad = await deploy(cwd, baseEnv(), fetch, true, flags, health.probe);
      expect(JSON.parse(bad.stdout).errors[0].code).toBe(DEPLOY_PREREQUISITE);
      expect(bad.stdout).not.toContain("private");
    }
    const port = await deploy(
      cwd,
      baseEnv({ COOLIFY_DOMAIN: "app.example.com:8443" }),
      fetch,
      true,
      healthFlags,
      health.probe,
    );
    expect(port.code).toBe(1);
    expect(calls).toHaveLength(0);
    const failed = await deploy(cwd, baseEnv(), fetch, true, healthFlags, health.probe);
    expect(JSON.parse(failed.stdout)).toMatchObject({
      errors: [{ code: DEPLOY_FAILED }],
      data: {
        deploymentUuid: DEPLOYMENT,
        wait: { deploymentStatus: "failed" },
        health: { outcome: "not-run" },
        diagnostic: { stage: "deployment" },
      },
    });
    expect(health.calls).toHaveLength(0);
  });

  it("keeps a failed legacy URL check separate from a successful deployment in text", async () => {
    const { fetch } = recordedFetch((call) => {
      if (call.url === "https://app.example.com")
        return { status: 500, json: { error: sensitiveLog } };
      if (call.url.includes("/logs?")) return { json: { logs: `P1001 ${sensitiveLog}` } };
      return happyPath()(call);
    });
    const result = await deploy(writeProject(sampleManifest()), baseEnv(), fetch, false, {
      wait: true,
      timeout: "1",
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(`Deployment ${DEPLOYMENT} finished`);
    expect(result.stderr).toContain("Stage: database");
    expect(result.stderr).toContain("P1001");
    expect(result.stderr).not.toMatch(/private-value|hunter2|synthetic/);
  });

  it("--wait follows the deployment and probes the public URL", async () => {
    const cwd = writeProject(sampleManifest());
    const { fetch, calls } = recordedFetch(happyPath());
    const human = await deploy(cwd, baseEnv(), fetch, false, { wait: true });
    expect(human.code).toBe(0);
    expect(human.stdout).toContain(`Deployment ${DEPLOYMENT} finished.`);
    expect(human.stdout).toContain("https://app.example.com answered HTTP 200.");
    const deployIndex = calls.findIndex((call) => call.url.includes("/deploy?uuid="));
    const statusIndex = calls.findIndex((call) => call.url.endsWith(`/deployments/${DEPLOYMENT}`));
    const probeIndex = calls.findIndex((call) => call.url === "https://app.example.com");
    expect(deployIndex).toBeGreaterThan(-1);
    expect(statusIndex).toBeGreaterThan(deployIndex);
    expect(probeIndex).toBeGreaterThan(statusIndex);
    expect(calls[probeIndex]?.authorization).toBeNull();

    const manifest = sampleManifest();
    coolifyBlock(manifest).applicationUuid = SERVICE;
    const json = await deploy(writeProject(manifest), baseEnv(), fetch, true, { wait: true });
    expect(JSON.parse(json.stdout).data.wait).toEqual({
      deploymentStatus: "finished",
      probe: { url: "https://app.example.com", status: 200 },
    });
  });

  it("--wait fails with the deployment id when the build fails", async () => {
    const cwd = writeProject(sampleManifest());
    const { fetch } = recordedFetch((call) => {
      if (call.url.endsWith(`/deployments/${DEPLOYMENT}`)) {
        return { json: { deployment_uuid: DEPLOYMENT, status: "failed" } };
      }
      return happyPath()(call);
    });
    const result = await deploy(cwd, baseEnv(), fetch, true, { wait: true });
    expect(result.code).toBe(1);
    const envelope = JSON.parse(result.stdout) as { errors: { code: string; message: string }[] };
    expect(envelope.errors[0]?.code).toBe(DEPLOY_FAILED);
    expect(envelope.errors[0]?.message).toContain(
      `Coolify deployment ${DEPLOYMENT} ended as failed.`,
    );
    expect(envelope.errors[0]?.message).toContain("Deployments tab in Coolify");
    expect(readFileSync(join(cwd, "epsylon.yaml"), "utf8")).toContain(
      `applicationUuid: ${SERVICE}`,
    );
  });

  it("rejects a --timeout that is not a positive whole number before any call", async () => {
    const cwd = writeProject(sampleManifest());
    for (const timeout of ["0", "-5", "1.5", "soon"]) {
      const result = await deploy(cwd, baseEnv(), failingFetch(), true, { wait: true, timeout });
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout).errors[0].code).toBe(DEPLOY_PREREQUISITE);
    }
  });

  it("does not wait without --wait", async () => {
    const cwd = writeProject(sampleManifest());
    const { fetch, calls } = recordedFetch(happyPath());
    const result = await deploy(cwd, baseEnv(), fetch, true);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).data.wait).toBeUndefined();
    expect(calls.some((call) => call.url.includes("/deployments/"))).toBe(false);
  });

  it("validates without creating, and status reads the saved service", async () => {
    const cwd = writeProject(sampleManifest());
    const created = recordedFetch(happyPath());
    const target = new CoolifyTarget({ fetch: created.fetch });
    const manifest = sampleManifest();
    await target.validate({ cwd, manifest, env: baseEnv() });
    expect(created.calls.some((call) => call.method === "POST")).toBe(false);
    expect(created.calls.map((call) => call.method)).toEqual(["GET", "GET"]);

    coolifyBlock(manifest).applicationUuid = SERVICE;
    const statusFetch = recordedFetch(happyPath());
    const status = await new CoolifyTarget({ fetch: statusFetch.fetch }).status({
      cwd,
      manifest,
      env: baseEnv(),
    });
    expect(status).toEqual({
      serviceUuid: SERVICE,
      created: false,
      url: null,
      domains: ["https://app.example.com"],
      deploymentUuid: null,
      domainConflicts: [],
      crons: { tasks: [], warnings: [] },
      database: null,
      backup: null,
    });
    expect(statusFetch.calls.some((call) => call.url.endsWith(`/applications/${SERVICE}`))).toBe(
      true,
    );
  });
});

function baseEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    COOLIFY_TOKEN: TOKEN,
    COOLIFY_DOMAIN: "app.example.com",
    EPSYLON_GIT_REPOSITORY: REPOSITORY_ENV,
    EPSYLON_GIT_BRANCH: BRANCH,
    API_TOKEN: SECRET,
    ...extra,
  };
}

function happyPath(options?: {
  projects?: { uuid: string; name: string }[];
  domains?: string[];
  deployKey?: boolean;
  /** Scheduled tasks Coolify already has (ADR-0009). */
  tasks?: Record<string, unknown>[];
  timezone?: string;
}): (call: Recorded) => { status?: number; json: unknown } {
  const projects = options?.projects ?? [{ uuid: "proj-1", name: "Demo" }];
  const domains = options?.domains ?? ["https://app.example.com"];
  // Like Coolify: no private_key_id, the clone method shows in git_repository.
  const repository = options?.deployKey ? "git@github.com:example/demo.git" : "example/demo";
  return (call) => {
    if (call.url.endsWith("/projects")) {
      return { json: projects };
    }
    if (call.url.endsWith("/servers")) {
      return { json: [{ uuid: "srv-1", name: "eu" }] };
    }
    if (call.url.endsWith("/envs/bulk")) {
      return { status: 201, json: [] };
    }
    if (call.url.includes("/scheduled-tasks")) {
      if (call.method === "GET") {
        return { json: options?.tasks ?? [] };
      }
      if (call.method === "POST") {
        const name = (call.body as { name?: string } | undefined)?.name ?? "";
        return { status: 201, json: { uuid: `task-${name.split("/").pop()}` } };
      }
      return { json: { message: "ok" } };
    }
    if (call.method === "GET" && /\/servers\/[^/]+$/.test(call.url)) {
      return { json: { uuid: "srv-1", settings: { server_timezone: options?.timezone ?? "UTC" } } };
    }
    if (call.method === "GET" && call.url.includes("/deployments/")) {
      return { json: { deployment_uuid: DEPLOYMENT, status: "finished" } };
    }
    if (call.url === "https://app.example.com") {
      return { json: {} };
    }
    if (call.method === "POST" && call.url.includes("/deploy?uuid=")) {
      const uuid = decodeURIComponent(call.url.split("/deploy?uuid=")[1] ?? "");
      return {
        json: {
          deployments: [
            {
              message: "Application deployment queued.",
              resource_uuid: uuid,
              deployment_uuid: DEPLOYMENT,
            },
          ],
        },
      };
    }
    if (
      call.method === "POST" &&
      (call.url.endsWith("/applications/public") ||
        call.url.endsWith("/applications/private-deploy-key"))
    ) {
      return { status: 201, json: { uuid: SERVICE } };
    }
    if (call.method === "PATCH" && call.url.includes("/applications/")) {
      return { json: { uuid: SERVICE } };
    }
    if (call.method === "GET" && call.url.includes("/applications/")) {
      return { json: { uuid: SERVICE, fqdn: domains.join(","), git_repository: repository } };
    }
    return { status: 404, json: { message: "not found" } };
  };
}

function recordedFetch(handler: (call: Recorded) => { status?: number; json: unknown }): {
  fetch: typeof globalThis.fetch;
  calls: Recorded[];
} {
  const calls: Recorded[] = [];
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = requestUrl(input);
    const method = init?.method ?? "GET";
    const authorization = authorizationHeader(init?.headers);
    const rawBody = init?.body;
    const body = typeof rawBody === "string" ? (JSON.parse(rawBody) as unknown) : undefined;
    const call: Recorded = { url, method, authorization, body };
    calls.push(call);
    const result = handler(call);
    return new Response(JSON.stringify(result.json), {
      status: result.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch: fetchImpl, calls };
}

function failingFetch(): typeof globalThis.fetch {
  const fetchImpl: typeof globalThis.fetch = () => {
    throw new Error("fetch should not be called");
  };
  return fetchImpl;
}

function requestUrl(input: Parameters<typeof globalThis.fetch>[0]): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

function authorizationHeader(
  headers: NonNullable<Parameters<typeof globalThis.fetch>[1]>["headers"],
): string | null {
  if (headers === undefined) {
    return null;
  }
  if (headers instanceof Headers) {
    return headers.get("Authorization");
  }
  if (Array.isArray(headers)) {
    const found = headers.find(([key]) => key.toLowerCase() === "authorization");
    return found?.[1] ?? null;
  }
  const record = headers as { Authorization?: string; authorization?: string };
  return record.Authorization ?? record.authorization ?? null;
}

async function deploy(
  cwd: string,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof globalThis.fetch,
  json = false,
  extra: Partial<Parameters<typeof runDeploy>[0]> = {},
  probe?: ProbeDependencies,
): Promise<{ stdout: string; stderr: string; code: number }> {
  let stdout = "";
  let stderr = "";
  let now = 0;
  const code = await runDeploy(
    { cwd, ...(json ? { json: true } : {}), ...extra },
    {
      writeOut: (text) => {
        stdout += text;
      },
      writeErr: (text) => {
        stderr += text;
      },
    },
    {
      fetch: fetchImpl,
      env,
      ...(probe ? { probe } : {}),
      clock: {
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      },
    },
  );
  return { stdout, stderr, code };
}

async function runCli(...args: string[]) {
  let stdout = "";
  let stderr = "";
  const program = buildProgram({
    writeOut: (text) => {
      stdout += text;
    },
    writeErr: (text) => {
      stderr += text;
    },
  }).exitOverride();
  await program.parseAsync(args, { from: "user" });
  return { stdout, stderr, exitCode: process.exitCode };
}

function writeProject(manifest: ManifestV1): string {
  const cwd = mkdtempSync(join(tmpdir(), "epsylon-deploy-"));
  writeManifestFile(join(cwd, "epsylon.yaml"), manifest);
  mkdirSync(join(cwd, ".epsylon"));
  writeFileSync(join(cwd, ".epsylon/docker-compose.yml"), COMPOSE);
  writeFileSync(join(cwd, ".epsylon/Dockerfile"), "FROM node:22-alpine\n");
  return cwd;
}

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
