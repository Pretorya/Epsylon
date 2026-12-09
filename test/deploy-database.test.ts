import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runDeploy } from "../src/commands/deploy.js";
import { runStatus } from "../src/commands/status.js";
import {
  readManifestFile,
  serializeManifestYaml,
  writeDatabaseUuid,
  writeManifestFile,
} from "../src/manifest/document.js";
import { type ManifestV1, manifestV1Schema } from "../src/manifest/schema.js";
import { DEPLOY_FAILED, DEPLOY_PREREQUISITE } from "../src/targets/errors.js";

/** Standalone Postgres kept by deploy (ADR-0011, #147). */

const APP = "app0000000000000000000001";
const DB = "db00000000000000000000001";
const TOKEN = "super-secret-token";
const DEPLOYMENT = "dep7k2m9q4x8w1z5";

const COMPOSE = `services:
  app:
    build:
      context: .
      dockerfile: .epsylon/Dockerfile
    expose:
      - "3000"
`;

interface Recorded {
  url: string;
  method: string;
  body: unknown;
}

interface FakeOptions {
  /** `GET /databases/{uuid}`; `null` answers 404. */
  database?: { is_public?: boolean; status?: string } | null;
  /** Keys returned by `GET /applications/{uuid}/envs`. */
  envKeys?: string[];
  /** Status for `POST /applications/public`. */
  createApplicationStatus?: number;
}

afterEach(() => {
  process.exitCode = undefined;
});

describe("deploy with a standalone Coolify Postgres", () => {
  it("creates the database before the application and wires it once", async () => {
    const cwd = writeProject(postgresManifest());
    const { fetch, calls } = fakeCoolify();
    const result = await deploy(cwd, fetch, { json: true });

    expect(result.code).toBe(0);
    const writes = calls.filter((call) => call.method !== "GET").map(route);
    expect(writes.slice(0, 2)).toEqual(["POST /databases/postgresql", "POST /applications/public"]);

    const create = calls.find((call) => route(call) === "POST /databases/postgresql");
    const body = create?.body as Record<string, unknown>;
    expect(body).toMatchObject({
      name: "demo-postgres",
      image: "postgres:16-alpine",
      postgres_user: "epsylon",
      postgres_db: "epsylon",
      is_public: false,
      instant_deploy: true,
      project_uuid: "proj-1",
      server_uuid: "srv-1",
    });
    const password = String(body.postgres_password);
    expect(password).toMatch(/^[0-9a-f]{64}$/);

    const app = calls.find((call) => route(call) === "POST /applications/public");
    expect(app?.body).toMatchObject({ connect_to_docker_network: true });

    const envs = calls.find((call) => call.url.endsWith("/envs/bulk"))?.body as {
      data: { key: string; value: string; is_shown_once: boolean }[];
    };
    const byKey = Object.fromEntries(envs.data.map((env) => [env.key, env]));
    const url = `postgres://epsylon:${password}@${DB}:5432/epsylon`;
    expect(byKey.DATABASE_URL).toEqual({ key: "DATABASE_URL", value: url, is_shown_once: true });
    expect(byKey.POSTGRES_URL?.value).toBe(url);
    expect(byKey.PGHOST?.value).toBe(DB);
    expect(byKey.PGPASSWORD?.value).toBe(password);
    expect(byKey.POSTGRES_PASSWORD).toBeUndefined();

    // The password never reaches the output or the manifest.
    expect(result.stdout).not.toContain(password);
    expect(result.stderr).not.toContain(password);
    const manifestText = readFileSync(join(cwd, "epsylon.yaml"), "utf8");
    expect(manifestText).not.toContain(password);

    const data = JSON.parse(result.stdout).data;
    expect(data.database).toEqual({ uuid: DB, action: "created" });
    const saved = readManifestFile(join(cwd, "epsylon.yaml"));
    expect(saved.target.coolify.databaseUuid).toBe(DB);
    expect(saved.target.coolify.applicationUuid).toBe(APP);
  });

  it("stops before any call when a connection variable comes from the environment", async () => {
    const cwd = writeProject(postgresManifest());
    const { fetch, calls } = fakeCoolify();
    const result = await deploy(cwd, fetch, { env: { DATABASE_URL: "postgres://elsewhere" } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("DATABASE_URL is set in the environment or --env-file");
    expect(calls).toHaveLength(0);
  });

  it("refuses a 0.3 deployment without --create-database and changes nothing", async () => {
    const manifest = postgresManifest();
    manifest.target.coolify.applicationUuid = APP;
    const cwd = writeProject(manifest);
    const { fetch, calls } = fakeCoolify();
    const result = await deploy(cwd, fetch, { json: true });

    expect(result.code).toBe(1);
    const error = JSON.parse(result.stdout).errors[0];
    expect(error.code).toBe(DEPLOY_PREREQUISITE);
    expect(error.message).toContain("Move Postgres out of the Compose file");
    expect(error.message).toContain("--create-database");
    expect(calls.filter((call) => call.method !== "GET")).toEqual([]);
    expect(readManifestFile(join(cwd, "epsylon.yaml")).target.coolify.databaseUuid).toBeUndefined();
  });

  it("creates the database for a 0.3 deployment with --create-database", async () => {
    const manifest = postgresManifest();
    manifest.target.coolify.applicationUuid = APP;
    const cwd = writeProject(manifest);
    const { fetch, calls } = fakeCoolify();
    const result = await deploy(cwd, fetch, { createDatabase: true });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`Created Coolify database ${DB}.`);
    const writes = calls.filter((call) => call.method !== "GET").map(route);
    expect(writes[0]).toBe("POST /databases/postgresql");
    expect(writes).toContain(`PATCH /applications/${APP}`);
    const patch = calls.find((call) => route(call) === `PATCH /applications/${APP}`);
    expect(patch?.body).toMatchObject({ connect_to_docker_network: true });
    const envs = calls.find((call) => call.url.endsWith("/envs/bulk"))?.body as {
      data: { key: string }[];
    };
    expect(envs.data.map((env) => env.key)).toContain("DATABASE_URL");

    // Saved after an earlier manifest without the field: the line is added after applicationUuid.
    const text = readFileSync(join(cwd, "epsylon.yaml"), "utf8");
    expect(text).toMatch(/applicationUuid: app0+1\n\s+databaseUuid: db0+1\n/);
  });

  it("keeps an existing database and does not send the connection variables again", async () => {
    const manifest = postgresManifest();
    manifest.target.coolify.applicationUuid = APP;
    manifest.target.coolify.databaseUuid = DB;
    const cwd = writeProject(manifest);
    const { fetch, calls } = fakeCoolify({ envKeys: ["DATABASE_URL", "API_TOKEN"] });
    const result = await deploy(cwd, fetch, { json: true });

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).data.database).toEqual({ uuid: DB, action: "unchanged" });
    expect(calls.some((call) => route(call) === "POST /databases/postgresql")).toBe(false);
    const envs = calls.find((call) => call.url.endsWith("/envs/bulk"))?.body as {
      data: { key: string }[];
    };
    expect(envs.data.map((env) => env.key)).toEqual(["API_TOKEN"]);
  });

  it.each([
    [{ database: null }, "was not found"],
    [{ database: { is_public: true } }, "is public"],
    [{ envKeys: ["API_TOKEN"] }, "DATABASE_URL is missing"],
  ] as [FakeOptions, string][])("stops on a database it cannot use (%o)", async (options, text) => {
    const manifest = postgresManifest();
    manifest.target.coolify.applicationUuid = APP;
    manifest.target.coolify.databaseUuid = DB;
    const cwd = writeProject(manifest);
    const { fetch, calls } = fakeCoolify(options);
    const result = await deploy(cwd, fetch, { json: true });

    expect(result.code).toBe(1);
    const error = JSON.parse(result.stdout).errors[0];
    expect(error.code).toBe(DEPLOY_PREREQUISITE);
    expect(error.message).toContain(text);
    expect(calls.filter((call) => call.method !== "GET")).toEqual([]);
  });

  it("saves the database uuid when the application create fails afterwards", async () => {
    const cwd = writeProject(postgresManifest());
    const { fetch, calls } = fakeCoolify({ createApplicationStatus: 422 });
    const result = await deploy(cwd, fetch, { json: true });

    expect(result.code).toBe(1);
    const error = JSON.parse(result.stdout).errors[0];
    expect(error.code).toBe(DEPLOY_FAILED);
    expect(error.message).toContain(`Coolify database ${DB} was created.`);
    expect(error.message).toContain("Saved target.coolify.databaseUuid");
    const create = calls.find((call) => route(call) === "POST /databases/postgresql");
    const password = String(
      (create?.body as { postgres_password?: string } | undefined)?.postgres_password,
    );
    expect(result.stdout).not.toContain(password);
    const saved = readManifestFile(join(cwd, "epsylon.yaml"));
    expect(saved.target.coolify.databaseUuid).toBe(DB);
    expect(saved.target.coolify.applicationUuid).toBeNull();
  });

  it("does nothing with databases when Postgres was not detected", async () => {
    const manifest = postgresManifest();
    manifest.database.postgres.detected = false;
    manifest.database.postgres.hints.envVarNames = [];
    const cwd = writeProject(manifest);
    const { fetch, calls } = fakeCoolify();
    // Without a managed database, DATABASE_URL is an ordinary required variable again.
    const result = await deploy(cwd, fetch, {
      json: true,
      env: { DATABASE_URL: "postgres://external" },
    });

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).data.database).toBeNull();
    expect(calls.some((call) => call.url.includes("/databases"))).toBe(false);
    const app = calls.find((call) => route(call) === "POST /applications/public");
    expect(app?.body).not.toHaveProperty("connect_to_docker_network");
  });
});

describe("status with a standalone Coolify Postgres", () => {
  it("shows the database", async () => {
    const manifest = postgresManifest();
    manifest.target.coolify.applicationUuid = APP;
    manifest.target.coolify.databaseUuid = DB;
    const cwd = writeProject(manifest);
    const { fetch } = fakeCoolify();

    const json = await status(cwd, fetch, true);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout).data.database).toEqual({
      uuid: DB,
      name: "demo-postgres",
      status: "running:healthy",
      isPublic: false,
    });
    const human = await status(cwd, fetch, false);
    expect(human.stdout).toContain(`Database ${DB} (demo-postgres): running:healthy`);
  });
});

describe("writeDatabaseUuid", () => {
  it("adds the line after applicationUuid and keeps comments", () => {
    const cwd = mkdtempSync(join(tmpdir(), "epsylon-dbuuid-"));
    const path = join(cwd, "epsylon.yaml");
    const manifest = postgresManifest();
    manifest.target.coolify.applicationUuid = APP;
    writeFileSync(path, `# kept\n${serializeManifestYaml(manifest)}`, "utf8");

    writeDatabaseUuid(path, DB);
    const first = readFileSync(path, "utf8");
    expect(first.startsWith("# kept\n")).toBe(true);
    expect(first).toContain(`    applicationUuid: ${APP}\n    databaseUuid: ${DB}\n`);

    writeDatabaseUuid(path, "db00000000000000000000002");
    expect(readManifestFile(path).target.coolify.databaseUuid).toBe("db00000000000000000000002");
    expect(readFileSync(path, "utf8").match(/databaseUuid/g)).toHaveLength(1);
  });

  it("rejects a value that is not a Coolify id", () => {
    const cwd = mkdtempSync(join(tmpdir(), "epsylon-dbuuid-"));
    const path = join(cwd, "epsylon.yaml");
    writeManifestFile(path, postgresManifest());
    expect(() => writeDatabaseUuid(path, "not a uuid!")).toThrow();
  });
});

function route(call: Recorded): string {
  return `${call.method} ${new URL(call.url).pathname.replace("/api/v1", "")}`;
}

function fakeCoolify(options: FakeOptions = {}): {
  fetch: typeof globalThis.fetch;
  calls: Recorded[];
} {
  const calls: Recorded[] = [];
  const handler = (call: Recorded): { status?: number; json: unknown } => {
    const path = new URL(call.url).pathname.replace("/api/v1", "");
    if (path === "/projects") return { json: [{ uuid: "proj-1", name: "Demo" }] };
    if (path === "/servers") return { json: [{ uuid: "srv-1", name: "eu" }] };
    if (call.method === "POST" && path === "/databases/postgresql") {
      return { status: 201, json: { uuid: DB } };
    }
    if (call.method === "GET" && path === `/databases/${DB}`) {
      if (options.database === null) return { status: 404, json: { message: "Not found." } };
      return {
        json: {
          uuid: DB,
          name: "demo-postgres",
          status: options.database?.status ?? "running:healthy",
          is_public: options.database?.is_public ?? false,
        },
      };
    }
    if (call.method === "GET" && path === `/applications/${APP}/envs`) {
      return { json: (options.envKeys ?? ["DATABASE_URL"]).map((key) => ({ key, value: null })) };
    }
    if (path.endsWith("/envs/bulk")) return { status: 201, json: [] };
    if (path.includes("/scheduled-tasks")) return { json: [] };
    if (call.method === "POST" && path === "/applications/public") {
      if (options.createApplicationStatus !== undefined) {
        return {
          status: options.createApplicationStatus,
          json: { message: "Validation failed.", errors: { name: ["bad"] } },
        };
      }
      return { status: 201, json: { uuid: APP } };
    }
    if (call.method === "PATCH" && path === `/applications/${APP}`) return { json: { uuid: APP } };
    if (call.method === "GET" && path === `/applications/${APP}`) {
      return {
        json: { uuid: APP, fqdn: "https://app.example.com", git_repository: "example/demo" },
      };
    }
    if (call.method === "GET" && path.startsWith("/deployments/applications/")) {
      return { json: [] };
    }
    if (call.method === "POST" && path === "/deploy") {
      return {
        json: {
          deployments: [{ message: "queued", resource_uuid: APP, deployment_uuid: DEPLOYMENT }],
        },
      };
    }
    return { status: 404, json: { message: "not found" } };
  };
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const rawBody = init?.body;
    const call: Recorded = {
      url,
      method: init?.method ?? "GET",
      body: typeof rawBody === "string" ? (JSON.parse(rawBody) as unknown) : undefined,
    };
    calls.push(call);
    const result = handler(call);
    return new Response(JSON.stringify(result.json), {
      status: result.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch: fetchImpl, calls };
}

async function deploy(
  cwd: string,
  fetchImpl: typeof globalThis.fetch,
  options: { json?: boolean; createDatabase?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
  let stdout = "";
  let stderr = "";
  const code = await runDeploy(
    {
      cwd,
      ...(options.json === true ? { json: true } : {}),
      ...(options.createDatabase === true ? { createDatabase: true } : {}),
    },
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
      env: {
        COOLIFY_TOKEN: TOKEN,
        COOLIFY_DOMAIN: "app.example.com",
        EPSYLON_GIT_REPOSITORY: "https://github.com/example/demo.git",
        EPSYLON_GIT_BRANCH: "main",
        API_TOKEN: "hunter2",
        ...options.env,
      },
      clock: { now: () => 0, sleep: async () => {} },
    },
  );
  return { stdout, stderr, code };
}

async function status(
  cwd: string,
  fetchImpl: typeof globalThis.fetch,
  json: boolean,
): Promise<{ stdout: string; stderr: string; code: number }> {
  let stdout = "";
  let stderr = "";
  const code = await runStatus(
    { cwd, ...(json ? { json: true } : {}) },
    {
      writeOut: (text) => {
        stdout += text;
      },
      writeErr: (text) => {
        stderr += text;
      },
    },
    { fetch: fetchImpl, env: { COOLIFY_TOKEN: TOKEN } },
  );
  return { stdout, stderr, code };
}

function writeProject(manifest: ManifestV1): string {
  const cwd = mkdtempSync(join(tmpdir(), "epsylon-deploy-db-"));
  writeManifestFile(join(cwd, "epsylon.yaml"), manifest);
  mkdirSync(join(cwd, ".epsylon"));
  writeFileSync(join(cwd, ".epsylon/docker-compose.yml"), COMPOSE);
  writeFileSync(join(cwd, ".epsylon/Dockerfile"), "FROM node:22-alpine\n");
  return cwd;
}

function postgresManifest(): ManifestV1 {
  return manifestV1Schema.parse({
    schemaVersion: 1,
    project: { name: "demo", root: "." },
    stack: { framework: "nextjs", nextVersion: "15.1.0", packageManager: "pnpm" },
    database: {
      postgres: {
        detected: true,
        hints: { envVarNames: ["DATABASE_URL", "PGHOST", "PGPASSWORD", "POSTGRES_URL"] },
      },
    },
    environment: {
      variables: [
        { name: "API_TOKEN", required: true, secret: true },
        { name: "DATABASE_URL", required: true, secret: true },
        { name: "POSTGRES_URL", required: false, secret: true },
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
      coolify: { apiUrl: "https://coolify.example.com", teamSlug: null, applicationUuid: null },
    },
  });
}
