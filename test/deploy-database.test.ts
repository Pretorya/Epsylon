import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runDeploy } from "../src/commands/deploy.js";
import { runStatus } from "../src/commands/status.js";
import { generateCompose, generateDockerFiles } from "../src/generators/docker.js";
import {
  readManifestFile,
  serializeManifestYaml,
  writeDatabaseUuid,
  writeManifestFile,
} from "../src/manifest/document.js";
import { coolifyBlock } from "../src/manifest/host.js";
import { type ManifestV1, manifestV1Schema } from "../src/manifest/schema.js";
import { DEPLOY_FAILED, DEPLOY_PREREQUISITE } from "../src/targets/errors.js";
import { projectFiles } from "./deploy-files.js";
import { savedCron, upgrades, verifyUpgrade } from "./manifest-upgrade.js";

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
  migrationStatus?: string;
  /** `GET /databases/{uuid}`; `null` answers 404. */
  database?: { image?: string; is_public?: boolean; status?: string } | null;
  /** Keys returned by `GET /applications/{uuid}/envs`. */
  envKeys?: string[];
  databaseUrl?: string;
  composeYaml?: string;
  /** Status for `POST /applications/public`. */
  createApplicationStatus?: number;
  /** `GET /s3-storages`. */
  storages?: Record<string, unknown>[];
  /** `GET /databases/{uuid}/backups`. */
  backups?: Record<string, unknown>[];
  /** `GET /databases/{uuid}/backups/{uuid}/executions`. */
  executions?: Record<string, unknown>[];
  /** Status for `POST /databases/{uuid}/backups`. */
  createBackupStatus?: number;
  /** `GET /applications/{uuid}/scheduled-tasks`. */
  tasks?: Record<string, unknown>[];
  /** `fqdn` of the application. */
  fqdn?: string;
}

const STORAGE = {
  uuid: "s3store0000000000000000001",
  name: "scw-fr",
  region: "fr-par",
  is_usable: true,
};

afterEach(() => {
  process.exitCode = undefined;
});

describe("deploy with a standalone Coolify Postgres", () => {
  it.each(upgrades)(
    "reuses the Coolify resources from $version before and after init --update",
    async (sample) => {
      const host = fakeCoolify({
        database: { image: `postgres:${sample.major}-alpine` },
        ...(sample.version === "0.8-workspace"
          ? {
              tasks: [
                {
                  ...savedCron,
                  uuid: "task-1",
                  frequency: "0 5 * * *",
                  container: "app",
                  timeout: 300,
                },
              ],
              backups: [
                {
                  uuid: "backup-1",
                  enabled: false,
                  frequency: "0 3 * * *",
                  save_s3: true,
                  s3_storage_uuids: [STORAGE.uuid],
                  database_backup_retention_days_s3: 30,
                },
              ],
            }
          : {}),
      });
      await verifyUpgrade(sample, "coolify", host.fetch, {
        COOLIFY_TOKEN: TOKEN,
        COOLIFY_DOMAIN: "app.example.com",
        EPSYLON_GIT_REPOSITORY: "https://github.com/example/demo.git",
        EPSYLON_GIT_BRANCH: "main",
      });
      const ids = sample.worker ? ["worker0001", APP] : [APP];
      const writes = [
        "POST /deploy",
        ...ids.flatMap((id) => [
          `PATCH /applications/${id}`,
          `PATCH /applications/${id}/envs/bulk`,
        ]),
      ];
      for (const call of host.calls.filter((c) => c.method !== "GET"))
        expect(writes).toContain(route(call));
      const starts = host.calls
        .filter((c) => c.method === "POST")
        .map((c) => new URL(c.url).searchParams.get("uuid"));
      expect(starts).toEqual([...ids, ...ids]);
    },
  );

  it("compares the default major when the host reports an image on an older manifest", async () => {
    const manifest = postgresManifest();
    coolifyBlock(manifest).applicationUuid = APP;
    coolifyBlock(manifest).databaseUuid = DB;
    const cwd = writeProject(manifest);
    const host = fakeCoolify({ database: { image: "postgres:18" } });
    const result = await deploy(cwd, host.fetch);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("Expected Postgres 16");
    expect(host.calls.every((call) => call.method === "GET")).toBe(true);
  });

  it("selects Postgres 18 on Coolify and stops before writes on version drift", async () => {
    const manifest = postgresManifest();
    manifest.database.postgres.major = 18;
    const cwd = writeProject(manifest);
    const first = fakeCoolify();
    expect((await deploy(cwd, first.fetch)).code).toBe(0);
    expect(
      first.calls.find((call) => route(call) === "POST /databases/postgresql")?.body,
    ).toMatchObject({ image: "postgres:18-alpine" });
    const same = fakeCoolify({
      database: { image: "docker.io/library/postgres:18.3-alpine@sha256:abc" },
    });
    expect((await deploy(cwd, same.fetch)).code).toBe(0);
    for (const image of ["postgres:16-alpine", "private-registry/postgres:unknown"]) {
      const host = fakeCoolify({ database: { image } });
      const blocked = await deploy(cwd, host.fetch);
      expect(blocked.code).not.toBe(0);
      expect(blocked.stderr).toContain("database.postgres.major");
      expect(blocked.stderr).not.toContain("private-registry");
      expect(host.calls.every((c) => c.method === "GET")).toBe(true);
      const drift = await status(cwd, host.fetch, true, { drift: true, strict: true });
      expect(drift.code).toBe(1);
      expect(JSON.parse(drift.stdout).data.drift.items).toContainEqual(
        expect.objectContaining({ kind: "database-version", item: DB }),
      );
      expect(drift.stdout).not.toContain("private-registry");
    }
  });

  it("waits for migrations before starting the Coolify web deployment, including updates", async () => {
    const manifest = postgresManifest();
    manifest.database.migrations = "prisma";
    manifest.environment.variables.push({
      name: "BUILD_KEY",
      required: false,
      secret: true,
      build: true,
    });
    const cwd = writeProject(manifest);
    const env = { BUILD_KEY: "test-private-key" };
    const missing = fakeCoolify();
    expect((await deploy(cwd, missing.fetch)).stderr).toContain("BUILD_KEY");
    expect(missing.calls).toHaveLength(0);
    for (const first of [true, false]) {
      const host = fakeCoolify();
      const result = await deploy(cwd, host.fetch, { env });
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(
        host.calls
          .filter((c) => c.url.includes("/deploy?"))
          .map((c) => new URL(c.url).searchParams.get("uuid")),
      ).toEqual(["worker0001", APP]);
      expect(host.calls.filter((c) => c.url.endsWith("/applications/public"))).toHaveLength(
        first ? 2 : 0,
      );
      expect(host.calls.find((c) => c.url.endsWith(`/${APP}/envs/bulk`))?.body).toMatchObject({
        data: expect.arrayContaining([
          expect.objectContaining({ key: "BUILD_KEY", is_shown_once: true, is_buildtime: true }),
          expect.objectContaining({ key: "API_TOKEN", is_buildtime: false }),
        ]),
      });
      const workerEnv = host.calls.find((c) => c.url.endsWith("/worker0001/envs/bulk"));
      expect(JSON.stringify(workerEnv?.body)).not.toMatch(/BUILD_KEY|API_TOKEN/);
      expect(JSON.stringify(workerEnv?.body).includes("DATABASE_URL")).toBe(first);
      expect(coolifyBlock(readManifestFile(join(cwd, "epsylon.yaml"))).migrationUuid).toBe(
        "worker0001",
      );
    }
    const host = fakeCoolify({ migrationStatus: "failed" });
    const result = await deploy(cwd, host.fetch, { wait: true, env });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("Database migration failed");
    expect(result.stderr).toContain("Resolve any partial migration");
    expect(result.stderr).toContain("deployment migration in Coolify");
    expect(result.stdout + result.stderr).not.toMatch(/postgres:|hunter2|test-private-key/);
    expect(host.calls.some((c) => c.url.endsWith(`uuid=${APP}`))).toBe(false);
  });

  it("retains all three Coolify ids when the first migration fails and reuses them on retry", async () => {
    const manifest = postgresManifest();
    manifest.database.migrations = "prisma";
    const cwd = writeProject(manifest);
    const host = fakeCoolify({ migrationStatus: "skipped" });
    const failed = await deploy(cwd, host.fetch, { wait: true, json: true });
    expect(failed.code).not.toBe(0);
    expect(failed.stdout).toContain("Database migration failed");
    expect(JSON.parse(failed.stdout).data.diagnostic.stage).toBe("migration");
    expect(coolifyBlock(readManifestFile(join(cwd, "epsylon.yaml")))).toMatchObject({
      migrationUuid: "worker0001",
      applicationUuid: APP,
      databaseUuid: DB,
    });
    const retry = fakeCoolify();
    expect((await deploy(cwd, retry.fetch)).code).toBe(0);
    expect(
      retry.calls.filter((c) => c.method === "POST" && !c.url.includes("/deploy?")),
    ).toHaveLength(0);
  });

  it("connects a new job to an existing managed database and fails closed if its URL is hidden", async () => {
    const manifest = postgresManifest();
    manifest.database.migrations = "prisma";
    coolifyBlock(manifest).applicationUuid = APP;
    coolifyBlock(manifest).databaseUuid = DB;
    const url = `postgres://epsylon:sensitive@${DB}:5432/epsylon`;
    const host = fakeCoolify({ databaseUrl: url });
    const result = await deploy(writeProject(manifest), host.fetch);
    expect(result.code).toBe(0);
    expect(result.stdout + result.stderr).not.toContain("sensitive");
    expect(host.calls.find((c) => c.url.endsWith("/worker0001/envs/bulk"))?.body).toMatchObject({
      data: expect.arrayContaining([
        expect.objectContaining({ key: "DATABASE_URL", value: url, is_buildtime: false }),
      ]),
    });
    const hidden = fakeCoolify();
    const preview = await deploy(writeProject(manifest), hidden.fetch, { dryRun: true });
    expect(preview.code).toBe(1);
    expect(preview.stderr).toContain("internal DATABASE_URL");
    expect(hidden.calls.every((c) => c.method === "GET")).toBe(true);
    const failed = await deploy(writeProject(manifest), hidden.fetch);
    expect(failed.stderr).toContain("internal DATABASE_URL");
    expect(hidden.calls.some((c) => c.url.includes("/deploy?"))).toBe(false);
  });

  it("uses only explicit machine settings and skips platform and missing optional names (#194)", async () => {
    const manifest = postgresManifest();
    manifest.environment.variables.push(
      { name: "TZ", required: false, secret: false },
      { name: "HTTPS_PROXY", required: false, secret: true },
      { name: "VERCEL_URL", required: true, secret: false },
      { name: "ARCJET_KEY", required: false, secret: true },
    );
    const cwd = writeProject(manifest);
    const { fetch, calls } = fakeCoolify();
    const result = await deploy(cwd, fetch, {
      env: { TZ: "local", HTTPS_PROXY: "local-proxy", ARCJET_KEY: "" },
    });
    expect(result.code).toBe(0);
    const bulk = calls.find((call) => call.url.endsWith("/envs/bulk"));
    expect(JSON.stringify(bulk?.body)).not.toMatch(/TZ|HTTPS_PROXY|ARCJET_KEY|VERCEL_URL/);
    expect(generateCompose(manifest)).toContain("ARCJET_KEY:\n");
    const missing = fakeCoolify();
    expect((await deploy(cwd, missing.fetch, { env: { API_TOKEN: "" } })).stderr).toContain(
      "API_TOKEN",
    );
    expect(missing.calls).toHaveLength(0);
  });

  it("sets only primary aliases, checks drift and repairs missing keys on an update (#195)", async () => {
    const manifest = postgresManifest();
    const aliases = ["DATABASE_URL_UNPOOLED", "DIRECT_DATABASE_URL", "DIRECT_URL"];
    manifest.database.postgres.hints.envVarNames.push(...aliases, "POSTGRES_REPLICA_URL");
    for (const name of aliases)
      manifest.environment.variables.push({ name, required: false, secret: true });
    const cwd = writeProject(manifest);
    const first = fakeCoolify();
    expect((await deploy(cwd, first.fetch)).code).toBe(0);
    const sent = (calls: Recorded[]) => {
      const body = calls.find((call) => call.url.endsWith("/envs/bulk"))?.body as {
        data: { key: string; value: string; is_shown_once: boolean }[];
      };
      return body.data;
    };
    const created = sent(first.calls);
    const url = created.find(({ key }) => key === "DATABASE_URL")?.value;
    expect(url).toBeTruthy();
    for (const key of aliases)
      expect(created).toContainEqual({ key, value: url, is_shown_once: true });
    expect(created.some(({ key }) => key === "POSTGRES_REPLICA_URL")).toBe(false);
    const existing = fakeCoolify({
      envKeys: ["DATABASE_URL", "DIRECT_URL"],
      databaseUrl: String(url),
    });
    const before = await status(cwd, existing.fetch, true, { drift: true });
    const items = JSON.parse(before.stdout).data.drift.items.map(
      (item: { item: string }) => item.item,
    );
    expect(items).toContain("DIRECT_DATABASE_URL");
    expect(items).toContain("DATABASE_URL_UNPOOLED");
    expect(items).not.toContain("DIRECT_URL");
    const updated = await deploy(cwd, existing.fetch);
    expect(updated.code).toBe(0);
    expect(sent(existing.calls).map(({ key }) => key)).toEqual([
      "API_TOKEN",
      "DATABASE_URL_UNPOOLED",
      "DIRECT_DATABASE_URL",
    ]);
    expect(sent(existing.calls)[1]?.value).toBe(url);
    expect(updated.stdout + updated.stderr + before.stdout).not.toContain(url);
    const locked = fakeCoolify({ envKeys: ["DATABASE_URL"] });
    expect((await deploy(cwd, locked.fetch)).stderr).toContain("epsylon plan");
    const composeYaml = generateCompose(manifest);
    writeFileSync(join(cwd, ".epsylon/docker-compose.yml"), composeYaml);
    expect((await deploy(cwd, locked.fetch)).code).toBe(0);
    expect(sent(locked.calls).map(({ key }) => key)).toEqual(["API_TOKEN"]);
    expect(composeYaml).toContain(`DIRECT_URL: \${DIRECT_URL:-\${DATABASE_URL}}`);
    const keys = ["API_TOKEN", "PGHOST", "PGPASSWORD", "POSTGRES_URL"];
    const loaded = fakeCoolify({ composeYaml, envKeys: [...keys, "DATABASE_URL"] });
    expect((await status(cwd, loaded.fetch, true, { drift: true, strict: true })).code).toBe(0);
    const lost = fakeCoolify({ composeYaml, envKeys: keys });
    const drift = await status(cwd, lost.fetch, true, { drift: true, strict: true });
    expect(drift.stdout).toContain("DIRECT_URL");
    expect(drift.code).toBe(1);
  });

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
    expect(coolifyBlock(saved).databaseUuid).toBe(DB);
    expect(coolifyBlock(saved).applicationUuid).toBe(APP);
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
    coolifyBlock(manifest).applicationUuid = APP;
    const cwd = writeProject(manifest);
    const { fetch, calls } = fakeCoolify();
    const result = await deploy(cwd, fetch, { json: true });

    expect(result.code).toBe(1);
    const error = JSON.parse(result.stdout).errors[0];
    expect(error.code).toBe(DEPLOY_PREREQUISITE);
    expect(error.message).toContain("Move Postgres out of the Compose file");
    expect(error.message).toContain("--create-database");
    const preview = await deploy(cwd, fetch, { dryRun: true, createDatabase: true });
    expect(preview.code).toBe(0);
    expect(preview.stdout).toContain("create database");
    expect(calls.filter((call) => call.method !== "GET")).toEqual([]);
    expect(coolifyBlock(readManifestFile(join(cwd, "epsylon.yaml"))).databaseUuid).toBeUndefined();
  });

  it("creates the database for a 0.3 deployment with --create-database", async () => {
    const manifest = postgresManifest();
    coolifyBlock(manifest).applicationUuid = APP;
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
    coolifyBlock(manifest).applicationUuid = APP;
    coolifyBlock(manifest).databaseUuid = DB;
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
    coolifyBlock(manifest).applicationUuid = APP;
    coolifyBlock(manifest).databaseUuid = DB;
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
    expect(coolifyBlock(saved).databaseUuid).toBe(DB);
    expect(coolifyBlock(saved).applicationUuid).toBeNull();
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

describe("deploy with a backup schedule (ADR-0011, #139)", () => {
  function withBackup(): ManifestV1 {
    const manifest = postgresManifest();
    coolifyBlock(manifest).backup = {
      storage: "scw-fr",
      schedule: "0 3 * * *",
      retentionDays: 30,
    };
    manifest.compliance.backup = { destinationRegion: "FR" };
    return manifest;
  }

  it.each(["first", "update", "invalid"])(
    "previews Coolify %s without writing or starting a deployment",
    async (phase) => {
      const manifest = withBackup();
      manifest.database.migrations = "prisma";
      manifest.environment.variables.push({
        name: "BUILD_KEY",
        build: true,
        secret: true,
        required: true,
      });
      manifest.vercel.crons = [{ path: "/sync", schedule: "0 1 * * *" }];
      if (phase !== "first")
        Object.assign(coolifyBlock(manifest), {
          applicationUuid: APP,
          databaseUuid: DB,
          migrationUuid: "worker0001",
        });
      const cwd = writeProject(manifest);
      const before = projectFiles(cwd);
      const { fetch, calls } = fakeCoolify({
        database: { is_public: phase === "invalid" },
        backups: ["a", "b"].map((uuid) => ({
          uuid,
          frequency: "0 4 * * *",
          save_s3: true,
          s3_storage_uuids: [STORAGE.uuid],
        })),
        databaseUrl: `postgres://user:synthetic-secret@${DB}/demo`,
      });
      const result = await deploy(cwd, fetch, {
        dryRun: true,
        json: true,
        env: { BUILD_KEY: "synthetic-build" },
      });
      expect(projectFiles(cwd)).toEqual(before);
      expect(
        calls.every(
          (call) =>
            call.method === "GET" && !call.url.includes("/deploy") && call.body === undefined,
        ),
      ).toBe(true);
      expect(JSON.stringify(calls) + result.stdout + result.stderr).not.toMatch(
        /synthetic-|hunter2|super-secret-token|postgres:\/\//,
      );
      if (phase === "invalid") {
        expect(result.code).toBe(1);
        expect(result.stdout).toContain("is public");
        return;
      }
      expect(result.code).toBe(0);
      const { data } = JSON.parse(result.stdout);
      expect(data).toMatchObject({ dryRun: true, host: "coolify", serverId: "srv-1" });
      const action = phase === "first" ? "create" : "update";
      for (const resource of ["application", "migration", "backup"])
        expect(data.changes).toContainEqual(expect.objectContaining({ resource, action }));
      for (const resource of ["database", "domain"])
        expect(data.changes).toContainEqual(
          expect.objectContaining({ resource, action: phase === "first" ? "create" : "unchanged" }),
        );
      expect(data.changes).toContainEqual(
        expect.objectContaining({
          resource: "build",
          variables: expect.arrayContaining(["BUILD_KEY", "EPSYLON_BUILD_ID"]),
        }),
      );
      expect(data.changes).toContainEqual(
        expect.objectContaining({ resource: "cron", action: "create" }),
      );
      if (phase === "update")
        expect(data.changes).toContainEqual(
          expect.objectContaining({ resource: "backup", action: "delete" }),
        );
    },
  );

  it("resolves the storage before any write and creates the schedule after the deployment", async () => {
    const cwd = writeProject(withBackup());
    const { fetch, calls } = fakeCoolify();
    const result = await deploy(cwd, fetch, { json: true });

    expect(result.code).toBe(0);
    const routes = calls.map(route);
    expect(routes.indexOf("GET /s3-storages")).toBeLessThan(
      routes.indexOf("POST /databases/postgresql"),
    );
    expect(routes.indexOf(`POST /databases/${DB}/backups`)).toBeGreaterThan(
      routes.indexOf("POST /deploy"),
    );
    const create = calls.find((call) => route(call) === `POST /databases/${DB}/backups`);
    expect(create?.body).toEqual({
      frequency: "0 3 * * *",
      save_s3: true,
      s3_storage_uuid: STORAGE.uuid,
      disable_local_backup: true,
      dump_all: false,
      database_backup_retention_days_s3: 30,
      enabled: true,
    });
    expect(JSON.parse(result.stdout).data.backup).toEqual({
      uuid: "bk-new",
      storage: STORAGE.uuid,
      schedule: "0 3 * * *",
      action: "created",
      deleted: [],
    });
  });

  it.each([
    [
      (m: ManifestV1) => {
        Object.assign(coolifyBlock(m).backup ?? {}, { schedule: "@daily" });
      },
      "five cron fields",
    ],
    [
      (m: ManifestV1) => {
        Object.assign(coolifyBlock(m).backup ?? {}, { retentionDays: 0 });
      },
      "above 0",
    ],
    [
      (m: ManifestV1) => {
        m.compliance.backup = undefined;
      },
      "destinationRegion is not",
    ],
    [
      (m: ManifestV1) => {
        m.compliance.backup = { destinationRegion: "US" };
      },
      "is not in the EU",
    ],
    [
      (m: ManifestV1) => {
        m.database.postgres.detected = false;
        m.database.postgres.hints.envVarNames = [];
      },
      "no Postgres was detected",
    ],
  ] as [(m: ManifestV1) => unknown, string][])(
    "stops before any call on an invalid block (%#)",
    async (edit, text) => {
      const manifest = withBackup();
      edit(manifest);
      const cwd = writeProject(manifest);
      const { fetch, calls } = fakeCoolify();
      const result = await deploy(cwd, fetch, {
        json: true,
        env: manifest.database.postgres.detected ? {} : { DATABASE_URL: "postgres://x" },
      });
      expect(result.code).toBe(1);
      const error = JSON.parse(result.stdout).errors[0];
      expect(error.code).toBe(DEPLOY_PREREQUISITE);
      expect(error.message).toContain(text);
      expect(calls).toHaveLength(0);
    },
  );

  it.each([
    [[], "No Coolify S3 storage is named"],
    [[{ ...STORAGE, is_usable: false }], "is not usable"],
    [
      [STORAGE, { ...STORAGE, uuid: "s3store0000000000000000002" }],
      "2 Coolify S3 storages are named",
    ],
  ] as [Record<string, unknown>[], string][])(
    "stops before any write on a storage it cannot use (%#)",
    async (storages, text) => {
      const cwd = writeProject(withBackup());
      const { fetch, calls } = fakeCoolify({ storages });
      const result = await deploy(cwd, fetch, { json: true });
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout).errors[0]).toMatchObject({ code: DEPLOY_PREREQUISITE });
      expect(JSON.parse(result.stdout).errors[0].message).toContain(text);
      expect(calls.filter((call) => call.method !== "GET")).toEqual([]);
    },
  );

  it("finds the storage by uuid too", async () => {
    const manifest = withBackup();
    Object.assign(coolifyBlock(manifest).backup ?? {}, { storage: STORAGE.uuid });
    const cwd = writeProject(manifest);
    const { fetch } = fakeCoolify();
    expect((await deploy(cwd, fetch)).code).toBe(0);
  });

  it("updates its schedule, deletes a duplicate and leaves other storages alone", async () => {
    const manifest = withBackup();
    coolifyBlock(manifest).applicationUuid = APP;
    coolifyBlock(manifest).databaseUuid = DB;
    const cwd = writeProject(manifest);
    const { fetch, calls } = fakeCoolify({
      backups: [
        {
          uuid: "bk-other",
          frequency: "0 1 * * *",
          save_s3: true,
          s3_storage_uuids: ["s3-elsewhere"],
        },
        { uuid: "bk-local", frequency: "0 2 * * *", save_s3: false, s3_storage_uuids: [] },
        {
          uuid: "bk-1",
          frequency: "0 4 * * *",
          enabled: false,
          save_s3: true,
          s3_storage_uuid: STORAGE.uuid,
          s3_storage_uuids: [STORAGE.uuid],
          database_backup_retention_days_s3: 30,
        },
        { uuid: "bk-2", frequency: "0 3 * * *", save_s3: true, s3_storage_uuids: [STORAGE.uuid] },
      ],
    });
    const result = await deploy(cwd, fetch, { json: true });

    expect(result.code).toBe(0);
    const writes = calls
      .filter((call) => call.method !== "GET" && call.url.includes("/backups"))
      .map((call) => ({ route: route(call), body: call.body }));
    expect(writes).toEqual([
      { route: `DELETE /databases/${DB}/backups/bk-2`, body: undefined },
      { route: `PATCH /databases/${DB}/backups/bk-1`, body: { frequency: "0 3 * * *" } },
    ]);
    expect(JSON.parse(result.stdout).data.backup).toMatchObject({
      uuid: "bk-1",
      action: "updated",
      deleted: ["bk-2"],
    });
  });

  it("leaves an up-to-date schedule alone", async () => {
    const manifest = withBackup();
    coolifyBlock(manifest).applicationUuid = APP;
    coolifyBlock(manifest).databaseUuid = DB;
    const cwd = writeProject(manifest);
    const { fetch, calls } = fakeCoolify({
      backups: [
        {
          uuid: "bk-1",
          frequency: "0 3 * * *",
          save_s3: true,
          s3_storage_uuids: [STORAGE.uuid],
          database_backup_retention_days_s3: 30,
        },
      ],
    });
    const result = await deploy(cwd, fetch, { json: true });
    expect(JSON.parse(result.stdout).data.backup).toMatchObject({ action: "unchanged" });
    expect(calls.some((call) => call.method !== "GET" && call.url.includes("/backups"))).toBe(
      false,
    );
  });

  it("names the deployment when the sync fails after it started", async () => {
    const cwd = writeProject(withBackup());
    const { fetch } = fakeCoolify({ createBackupStatus: 422 });
    const result = await deploy(cwd, fetch, { json: true });
    expect(result.code).toBe(1);
    const error = JSON.parse(result.stdout).errors[0];
    expect(error.code).toBe(DEPLOY_FAILED);
    expect(error.message).toContain(`Deployment ${DEPLOYMENT} started, but the backup schedule`);
    expect(coolifyBlock(readManifestFile(join(cwd, "epsylon.yaml"))).databaseUuid).toBe(DB);
  });

  it("shows the last run in status, with the S3 key to restore", async () => {
    const manifest = withBackup();
    coolifyBlock(manifest).applicationUuid = APP;
    coolifyBlock(manifest).databaseUuid = DB;
    const cwd = writeProject(manifest);
    const { fetch } = fakeCoolify({
      backups: [
        { uuid: "bk-1", frequency: "0 3 * * *", save_s3: true, s3_storage_uuids: [STORAGE.uuid] },
      ],
      executions: [
        { status: "failed", size: 0, created_at: "2026-12-08T03:00:00Z", filename: "/data/a.dmp" },
        {
          status: "success",
          size: 1776,
          created_at: "2026-12-09T03:00:00Z",
          filename: "/data/b.dmp",
        },
      ],
    });
    const json = await status(cwd, fetch, true);
    expect(JSON.parse(json.stdout).data.backup).toEqual({
      uuid: "bk-1",
      storage: STORAGE.uuid,
      schedule: "0 3 * * *",
      enabled: true,
      lastRun: {
        status: "success",
        size: 1776,
        createdAt: "2026-12-09T03:00:00Z",
        key: "data/b.dmp",
      },
    });
    const human = await status(cwd, fetch, false);
    expect(human.stdout).toContain("Backup bk-1 (0 3 * * *) to S3 storage");
    expect(human.stdout).toContain("last run success at 2026-12-09T03:00:00Z, 1776 bytes");
  });
});

describe("deploy with the Valkey service (#141)", () => {
  function kvManifest(): ManifestV1 {
    const manifest = postgresManifest();
    manifest.database.postgres.detected = false;
    manifest.database.postgres.hints.envVarNames = [];
    manifest.environment.variables = [{ name: "API_TOKEN", required: true, secret: true }];
    manifest.vercel.vendorServices = [{ package: "@vercel/kv", impact: "blocking" }];
    return manifest;
  }

  function sentEnvs(calls: Recorded[]): { key: string; value: string; is_shown_once: boolean }[] {
    const bulk = calls.find((call) => call.url.endsWith("/envs/bulk"))?.body as
      | { data: { key: string; value: string; is_shown_once: boolean }[] }
      | undefined;
    return bulk?.data ?? [];
  }

  it("generates KV_PASSWORD on create, locked, and never prints it", async () => {
    const cwd = writeProject(kvManifest());
    const { fetch, calls } = fakeCoolify();
    const result = await deploy(cwd, fetch, { json: true });
    expect(result.code).toBe(0);
    const password = sentEnvs(calls).find((env) => env.key === "KV_PASSWORD");
    expect(password?.value).toMatch(/^[0-9a-f]{64}$/);
    expect(password?.is_shown_once).toBe(true);
    expect(result.stdout + result.stderr).not.toContain(String(password?.value));
    expect(readFileSync(join(cwd, "epsylon.yaml"), "utf8")).not.toContain(String(password?.value));
    expect(calls.some((call) => call.url.includes("/databases"))).toBe(false);
  });

  it("does not replace the password an existing application already has", async () => {
    const manifest = kvManifest();
    coolifyBlock(manifest).applicationUuid = APP;
    const cwd = writeProject(manifest);
    const kept = fakeCoolify({ envKeys: ["API_TOKEN", "KV_PASSWORD"] });
    expect((await deploy(cwd, kept.fetch)).code).toBe(0);
    expect(sentEnvs(kept.calls).map((env) => env.key)).toEqual(["API_TOKEN"]);

    const missing = fakeCoolify({ envKeys: ["API_TOKEN"] });
    expect((await deploy(cwd, missing.fetch)).code).toBe(0);
    expect(sentEnvs(missing.calls).map((env) => env.key)).toEqual(["API_TOKEN", "KV_PASSWORD"]);
  });

  it("sends a KV_PASSWORD from the shell as given", async () => {
    const manifest = kvManifest();
    coolifyBlock(manifest).applicationUuid = APP;
    const cwd = writeProject(manifest);
    const { fetch, calls } = fakeCoolify({ envKeys: ["KV_PASSWORD"] });
    const result = await deploy(cwd, fetch, { env: { KV_PASSWORD: "chosen-by-me" } });
    expect(result.code).toBe(0);
    expect(sentEnvs(calls).find((env) => env.key === "KV_PASSWORD")).toEqual({
      key: "KV_PASSWORD",
      value: "chosen-by-me",
      is_shown_once: true,
    });
    expect(result.stdout + result.stderr).not.toContain("chosen-by-me");
  });
});

describe("status --drift (#143)", () => {
  function deployed(): ManifestV1 {
    const manifest = postgresManifest();
    coolifyBlock(manifest).applicationUuid = APP;
    coolifyBlock(manifest).databaseUuid = DB;
    coolifyBlock(manifest).backup = {
      storage: "scw-fr",
      schedule: "0 3 * * *",
      retentionDays: 30,
    };
    manifest.compliance.backup = { destinationRegion: "FR" };
    manifest.vercel.crons = [{ path: "/api/cron", schedule: "0 5 * * *" }];
    return manifest;
  }
  const task = (overrides: Record<string, unknown> = {}) => ({
    uuid: "task-1",
    name: "epsylon cron /api/cron",
    frequency: "0 5 * * *",
    container: "app",
    timeout: 300,
    enabled: true,
    ...overrides,
  });
  const schedule = (overrides: Record<string, unknown> = {}) => ({
    uuid: "bk-1",
    frequency: "0 3 * * *",
    save_s3: true,
    s3_storage_uuids: [STORAGE.uuid],
    database_backup_retention_days_s3: 30,
    ...overrides,
  });
  const allEnv = ["API_TOKEN", "DATABASE_URL", "PGHOST", "PGPASSWORD", "POSTGRES_URL"];
  const domainEnv = { COOLIFY_DOMAIN: "app.example.com" };

  it("reports nothing when Coolify matches the manifest", async () => {
    const cwd = writeProject(deployed());
    const { fetch, calls } = fakeCoolify({
      envKeys: allEnv,
      tasks: [task()],
      backups: [schedule()],
    });
    const human = await status(cwd, fetch, false, { drift: true, strict: true, env: domainEnv });
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("Drift: none.");
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });

  it("lists every difference, names only, and fails only with --strict", async () => {
    const cwd = writeProject(deployed());
    const { fetch } = fakeCoolify({
      envKeys: ["DATABASE_URL", "PGHOST", "PGPASSWORD", "POSTGRES_URL"],
      fqdn: "https://app.example.com,https://old.example.com",
      tasks: [
        task({ frequency: "0 6 * * *", enabled: false, disabled_reason: "too many failures" }),
        task({ uuid: "task-2", name: "epsylon cron /api/old" }),
      ],
      database: { is_public: true },
      backups: [schedule({ frequency: "0 4 * * *", database_backup_retention_days_s3: 7 })],
    });

    const json = await status(cwd, fetch, true, { drift: true, env: domainEnv });
    expect(json.code).toBe(0);
    const data = JSON.parse(json.stdout).data;
    expect(
      data.drift.items.map((item: { kind: string; item: string }) => `${item.kind} ${item.item}`),
    ).toEqual([
      "variable-missing API_TOKEN",
      "domain-extra https://old.example.com",
      "cron-changed /api/cron",
      "cron-disabled /api/cron",
      "cron-extra /api/old",
      `database-public ${DB}`,
      "backup-changed bk-1",
    ]);
    expect(data.drift.skipped).toEqual([]);

    const strict = await status(cwd, fetch, true, { drift: true, strict: true, env: domainEnv });
    expect(strict.code).toBe(1);
    expect(JSON.parse(strict.stdout)).toMatchObject({
      status: "error",
      errors: [{ code: "DRIFT_DETECTED" }],
    });
    const human = await status(cwd, fetch, false, { drift: true, strict: true, env: domainEnv });
    expect(human.stdout).toContain("Drift: 7 differences.");
    expect(human.stdout).toContain(
      "cron-changed: Scheduled task for cron /api/cron: schedule 0 6 * * *, not 0 5 * * *.",
    );
    expect(human.stderr).toContain("7 differences between epsylon.yaml and Coolify");
  });

  it("reports missing pieces, and skips domains without COOLIFY_DOMAIN", async () => {
    const cwd = writeProject(deployed());
    const { fetch } = fakeCoolify({ envKeys: allEnv, fqdn: "https://other.example.com" });

    const withDomain = await status(cwd, fetch, true, { drift: true, env: domainEnv });
    const kinds = JSON.parse(withDomain.stdout).data.drift.items.map(
      (item: { kind: string }) => item.kind,
    );
    expect(kinds).toEqual(["domain-missing", "domain-extra", "cron-missing", "backup-missing"]);

    const without = await status(cwd, fetch, true, { drift: true });
    const drift = JSON.parse(without.stdout).data.drift;
    expect(drift.items.map((item: { kind: string }) => item.kind)).toEqual([
      "cron-missing",
      "backup-missing",
    ]);
    expect(drift.skipped[0]).toContain("COOLIFY_DOMAIN is not set");
  });

  it("refuses --strict without --drift", async () => {
    const cwd = writeProject(deployed());
    const { fetch, calls } = fakeCoolify();
    const result = await status(cwd, fetch, false, { strict: true });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("--strict only works with --drift");
    expect(calls).toHaveLength(0);
  });
});

describe("status with a standalone Coolify Postgres", () => {
  it("shows the database", async () => {
    const manifest = postgresManifest();
    coolifyBlock(manifest).applicationUuid = APP;
    coolifyBlock(manifest).databaseUuid = DB;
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
    coolifyBlock(manifest).applicationUuid = APP;
    writeFileSync(path, `# kept\n${serializeManifestYaml(manifest)}`, "utf8");

    writeDatabaseUuid(path, DB);
    const first = readFileSync(path, "utf8");
    expect(first.startsWith("# kept\n")).toBe(true);
    expect(first).toContain(`    applicationUuid: ${APP}\n    databaseUuid: ${DB}\n`);

    writeDatabaseUuid(path, "db00000000000000000000002");
    expect(coolifyBlock(readManifestFile(path)).databaseUuid).toBe("db00000000000000000000002");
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
    if (path === "/servers/srv-1")
      return { json: { uuid: "srv-1", settings: { server_timezone: "UTC" } } };
    if (path === "/servers") return { json: [{ uuid: "srv-1", name: "eu" }] };
    if (call.method === "POST" && path === "/databases/postgresql") {
      return { status: 201, json: { uuid: DB } };
    }
    if (path === "/s3-storages") return { json: options.storages ?? [STORAGE] };
    if (path === `/databases/${DB}/backups`) {
      if (call.method === "GET") return { json: options.backups ?? [] };
      if (options.createBackupStatus !== undefined) {
        return { status: options.createBackupStatus, json: { message: "Validation failed." } };
      }
      return { status: 201, json: { uuid: "bk-new", message: "created" } };
    }
    if (path.startsWith(`/databases/${DB}/backups/`)) {
      if (path.endsWith("/executions")) return { json: options.executions ?? [] };
      return { json: { message: "ok" } };
    }
    if (call.method === "GET" && path === `/databases/${DB}`) {
      if (options.database === null) return { status: 404, json: { message: "Not found." } };
      return {
        json: {
          uuid: DB,
          name: "demo-postgres",
          status: options.database?.status ?? "running:healthy",
          image: options.database?.image,
          is_public: options.database?.is_public ?? false,
        },
      };
    }
    if (call.method === "GET" && path === `/applications/${APP}/envs`) {
      return {
        json: (options.envKeys ?? ["DATABASE_URL"]).map((key) => ({
          key,
          value: key === "DATABASE_URL" ? (options.databaseUrl ?? null) : null,
        })),
      };
    }
    if (path === "/applications/worker0001")
      return { json: { uuid: "worker0001", git_repository: "example/demo" } };
    if (path === "/applications/worker0001/envs")
      return { json: [{ key: "DATABASE_URL", value: null }] };
    if (path === "/deployments/migration")
      return {
        json: { status: options.migrationStatus ?? "finished", logs: "P3018 postgres://hidden" },
      };
    if (path === "/deploy" && call.url.endsWith("uuid=worker0001"))
      return {
        json: {
          deployments: [
            { message: "queued", resource_uuid: "worker0001", deployment_uuid: "migration" },
          ],
        },
      };
    if (path.endsWith("/envs/bulk")) return { status: 201, json: [] };
    if (path.includes("/scheduled-tasks")) {
      return { json: call.method === "GET" ? (options.tasks ?? []) : [] };
    }
    if (call.method === "POST" && path === "/applications/public") {
      if (options.createApplicationStatus !== undefined) {
        return {
          status: options.createApplicationStatus,
          json: { message: "Validation failed.", errors: { name: ["bad"] } },
        };
      }
      if (
        (call.body as { docker_compose_location: string }).docker_compose_location ===
        "/.epsylon/docker-compose.migrate.yml"
      )
        return { status: 201, json: { uuid: "worker0001" } };
      return { status: 201, json: { uuid: APP } };
    }
    if (call.method === "PATCH" && path === `/applications/${APP}`) return { json: { uuid: APP } };
    if (call.method === "GET" && path === `/applications/${APP}`) {
      return {
        json: {
          uuid: APP,
          fqdn: options.fqdn ?? "https://app.example.com",
          docker_compose_raw: options.composeYaml,
          git_repository: "example/demo",
        },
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
  options: {
    dryRun?: boolean;
    json?: boolean;
    wait?: boolean;
    createDatabase?: boolean;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
  let stdout = "";
  let stderr = "";
  const code = await runDeploy(
    {
      cwd,
      ...(options.dryRun ? { dryRun: true } : {}),
      ...(options.json === true ? { json: true } : {}),
      ...(options.wait ? { wait: true } : {}),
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
  options: { drift?: boolean; strict?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
  let stdout = "";
  let stderr = "";
  const code = await runStatus(
    {
      cwd,
      ...(json ? { json: true } : {}),
      ...(options.drift === true ? { drift: true } : {}),
      ...(options.strict === true ? { strict: true } : {}),
    },
    {
      writeOut: (text) => {
        stdout += text;
      },
      writeErr: (text) => {
        stderr += text;
      },
    },
    { fetch: fetchImpl, env: { COOLIFY_TOKEN: TOKEN, ...options.env } },
  );
  return { stdout, stderr, code };
}

function writeProject(manifest: ManifestV1): string {
  const cwd = mkdtempSync(join(tmpdir(), "epsylon-deploy-db-"));
  writeManifestFile(join(cwd, "epsylon.yaml"), manifest);
  mkdirSync(join(cwd, ".epsylon"));
  writeFileSync(join(cwd, ".epsylon/docker-compose.yml"), COMPOSE);
  writeFileSync(join(cwd, ".epsylon/Dockerfile"), "FROM node:22-alpine\n");
  if (manifest.database.migrations)
    for (const file of generateDockerFiles(manifest))
      writeFileSync(join(cwd, file.relativePath), file.contents);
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
