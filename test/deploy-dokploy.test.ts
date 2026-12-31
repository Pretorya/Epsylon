import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { runDeploy } from "../src/commands/deploy.js";
import { runPlan } from "../src/commands/plan.js";
import type { ProbeDependencies } from "../src/commands/probe.js";
import { runStatus } from "../src/commands/status.js";
import { readManifestFile, writeManifestFile } from "../src/manifest/document.js";
import { type ManifestV1, manifestV1Schema } from "../src/manifest/schema.js";
import { createTarget } from "../src/targets/create.js";
import { readEnvText } from "../src/targets/dokploy/env-text.js";
import { projectFiles } from "./deploy-files.js";
import {
  diagnosticCases,
  fakeHealth,
  healthFlags,
  invalidHealthOptions,
  sensitiveLog,
} from "./deploy-health.js";
import { dokployFailure, nestedFailure } from "./fixtures/deployment-failures.js";
import {
  savedCron,
  upgrades,
  verifyUpgrade,
  workspace08,
  workspaceUpgrade,
} from "./manifest-upgrade.js";

const KEY = "dokploy-api-key";
const SECRET = "hunter2";
const HOST = "shop.example.com";
/** YAML would read it as a number without quotes. */
const COMPOSE = "12e5";
const POSTGRES = "-pg_1";
const DESTINATION = "dest_1";
const WORKLOAD_IP = "198.51.100.15";
const API_IP = "203.0.113.7";
/** Every field `backup.update` asks for (seen on v0.31.12). */
const BACKUP_FIELDS = [
  "backupId",
  "schedule",
  "enabled",
  "prefix",
  "destinationId",
  "database",
  "keepLatestCount",
  "serviceName",
  "metadata",
  "databaseType",
];

interface Call {
  method: string;
  procedure: string;
  query: Record<string, string>;
  body: Record<string, unknown>;
}

interface Deployment {
  deploymentId: string;
  title: string;
  status: string;
  createdAt: string;
}

/** A Dokploy that keeps its state, with the behaviour seen in docs/spikes/dokploy-api.md. */
class FakeDokploy {
  calls: Call[] = [];
  publicIp = API_IP;
  dns: string[] = [];
  https: string[] = [];
  onCall?: (call: Call) => void;
  createdPlacement: Partial<
    Record<"database" | "migration" | "application", Record<string, unknown>>
  > = {};
  cloud: unknown = false;
  settings: unknown = { remoteServersOnly: false, monitoringToken: SECRET };
  server: Record<string, unknown> = {
    ipAddress: WORKLOAD_IP,
    serverId: "srv_1",
    serverStatus: "active",
    serverType: "deploy",
    privateKey: SECRET,
  };
  apiKey = KEY;
  environments = [{ environmentId: "env-1", name: "production", isDefault: true }];
  projects = 1;
  compose: Record<string, unknown> | null = null;
  migration: Record<string, unknown> | null = null;
  domains: Record<string, unknown>[] = [];
  otherDomains: Record<string, unknown>[] = [];
  deployments: Deployment[] = [];
  postgres: Record<string, unknown> | null = null;
  backups: Record<string, unknown>[] = [];
  // The scheduler can disagree with postgres.one on Cloud v0.32.0 (#245).
  timers = new Map<unknown, unknown>();
  hideBackups = false;
  backupRuns: Deployment[] = [];
  schedules: Record<string, unknown>[] = [];
  /** Lists of deployments answered before the new one appears. */
  queueReads = 0;
  finalStatus = "done";
  log = dokployFailure;
  /** Deployments someone else starts at the same time. */
  concurrent = 0;
  failures = new Map<string, { status: number; body: unknown }>();
  private queued: Deployment[] = [];

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === HOST) {
      return new Response("ok");
    }
    expect(url.origin).toBe("https://dokploy.example.com");
    const call: Call = {
      method: init?.method ?? "GET",
      procedure: url.pathname.replace("/api/", ""),
      query: Object.fromEntries(url.searchParams),
      body: init?.body === undefined ? {} : JSON.parse(String(init.body)),
    };
    this.calls.push(call);
    this.onCall?.(call);
    if (new Headers(init?.headers).get("x-api-key") !== this.apiKey) {
      return Response.json({ message: "Unauthorized" }, { status: 401 });
    }
    const failure = this.failures.get(call.procedure);
    if (failure !== undefined) {
      return Response.json(failure.body, { status: failure.status });
    }
    return this.answer(call);
  };

  procedures(method?: string): string[] {
    return this.calls
      .filter((call) => method === undefined || call.method === method)
      .map(({ procedure }) => procedure);
  }

  sent(procedure: string): Record<string, unknown> | undefined {
    return this.calls.findLast((call) => call.procedure === procedure)?.body;
  }

  private answer({ procedure, body, query }: Call): Response {
    if (procedure === "compose.create" && String(body.name).endsWith("-migrations")) {
      this.migration = {
        ...body,
        composeId: "worker",
        appName: "migration-abc",
        env: null,
        serverId: body.serverId ?? null,
        ...this.createdPlacement.migration,
      };
      return Response.json(this.migration);
    }
    if (procedure === "compose.one" && query.composeId === "worker")
      return Response.json(this.migration);
    if (
      (procedure === "compose.update" || procedure === "compose.saveEnvironment") &&
      body.composeId === "worker"
    ) {
      this.migration = { ...this.migration, ...body };
      return Response.json(true);
    }
    switch (procedure) {
      case "settings.isCloud":
        return Response.json(this.cloud);
      case "settings.getWebServerSettings":
        return Response.json(this.settings);
      case "server.one":
        return Response.json(this.server);
      case "project.all":
        return Response.json(
          Array.from({ length: this.projects }, (_, index) => ({
            name: `project ${index + 1}`,
            environments: this.environments.map((environment) => ({
              ...environment,
              environmentId: index === 0 ? environment.environmentId : `env-${index + 1}`,
            })),
          })),
        );
      case "compose.one":
        return this.compose === null
          ? Response.json({ message: "Service not found", code: "NOT_FOUND" }, { status: 404 })
          : Response.json(this.compose);
      case "compose.create":
        this.compose = {
          ...body,
          composeId: COMPOSE,
          appName: `${String(body.appName)}-a1b2c3`,
          env: null,
          createEnvFile: true,
          serverId: body.serverId ?? null,
          ...this.createdPlacement.application,
        };
        return Response.json(this.compose);
      case "postgres.create":
        this.postgres = {
          ...body,
          postgresId: POSTGRES,
          appName: `${String(body.appName)}-d4e5f6`,
          applicationStatus: "idle",
          externalPort: null,
          serverId: body.serverId ?? null,
          ...this.createdPlacement.database,
        };
        return Response.json(this.postgres);
      case "postgres.one":
        return this.postgres === null
          ? Response.json({ message: "Postgres not found", code: "NOT_FOUND" }, { status: 404 })
          : Response.json({
              ...this.postgres,
              backups: this.hideBackups
                ? undefined
                : this.backups.map((backup) => ({
                    ...backup,
                    destination: { destinationId: backup.destinationId, region: "fr-par" },
                  })),
            });
      case "postgres.deploy":
        this.postgres = { ...this.postgres, applicationStatus: "done" };
        return Response.json(this.postgres);
      case "backup.create":
        if (body.destinationId !== DESTINATION) {
          return Response.json(
            { message: "Destination not found", code: "BAD_REQUEST" },
            { status: 400 },
          );
        }
        this.backups.push({ ...body, backupId: `backup-${this.backups.length + 1}` });
        this.timers.set(this.backups.at(-1)?.backupId, body.schedule);
        return Response.json(this.backups.at(-1));
      case "backup.update": {
        const missing = BACKUP_FIELDS.filter((field) => !(field in body));
        if (missing.length > 0) {
          return Response.json(
            {
              message: "Input validation failed",
              data: {
                zodError: { fieldErrors: Object.fromEntries(missing.map((name) => [name, []])) },
              },
            },
            { status: 400 },
          );
        }
        if (body.enabled) this.timers.set(body.backupId, body.schedule);
        else if (this.timers.get(body.backupId) === body.schedule)
          this.timers.delete(body.backupId);
        this.backups = this.backups.map((backup) =>
          backup.backupId === body.backupId ? { ...backup, ...body } : backup,
        );
        return new Response("");
      }
      case "backup.remove":
        this.timers.delete(body.backupId);
        this.backups = this.backups.filter((backup) => backup.backupId !== body.backupId);
        return Response.json({});
      case "schedule.list":
        return Response.json(this.schedules);
      case "schedule.create":
        this.schedules.push({
          timezone: null,
          shellType: "bash",
          deployments: [],
          ...body,
          scheduleId: `schedule-${this.schedules.length + 1}`,
        });
        return Response.json(this.schedules.at(-1));
      case "schedule.update":
        this.schedules = this.schedules.map((schedule) =>
          schedule.scheduleId === body.scheduleId ? { ...schedule, ...body } : schedule,
        );
        return Response.json({});
      case "schedule.delete":
        this.schedules = this.schedules.filter(
          (schedule) => schedule.scheduleId !== body.scheduleId,
        );
        return Response.json({});
      case "deployment.allByType":
        return Response.json(this.backupRuns);
      case "compose.update":
      case "compose.saveEnvironment":
        this.compose = { ...this.compose, ...body };
        return Response.json(true);
      case "domain.byComposeId":
        return Response.json(this.domains);
      case "overview.domains":
        return Response.json(this.otherDomains);
      case "domain.create":
        this.domains.push({ ...body, enabled: true });
        return Response.json(body);
      case "compose.deploy": {
        // The title is replaced by the commit message, as with a git source.
        this.queued = Array.from({ length: this.concurrent + 1 }, (_, index) => ({
          deploymentId: `dep-${this.deployments.length + index + 1}`,
          title: "feat: commit message",
          status: this.finalStatus,
          createdAt: "2026-12-16T10:00:00.000Z",
        }));
        return Response.json({ success: true, message: "Deployment queued" });
      }
      case "deployment.readLogs":
        return Response.json(this.log);
      case "deployment.allByCompose":
        if (this.queued.length > 0 && this.queueReads === 0) {
          this.deployments = [...this.queued, ...this.deployments];
          this.queued = [];
        } else if (this.queued.length > 0) {
          this.queueReads -= 1;
        }
        return Response.json(this.deployments);
      default:
        throw new Error(`unexpected call: ${procedure}`);
    }
  }
}

let dokploy: FakeDokploy;
beforeEach(() => {
  dokploy = new FakeDokploy();
});

describe("Dokploy upgrades", () => {
  it.each([
    ...upgrades.map((sample) => ({
      sample: sample.version === "0.8-workspace" ? { ...sample, worker: false } : sample,
      mode: "local",
    })),
    { sample: workspace08, mode: "remote" },
    { sample: workspace08, mode: "cloud" },
    { sample: workspaceUpgrade, mode: "remote" },
    { sample: workspaceUpgrade, mode: "cloud" },
  ])(
    "reuses $sample.version resources on $mode before and after init --update",
    async ({ sample, mode }) => {
      const remote = mode !== "local";
      dokploy.cloud = mode === "cloud";
      const placement = { serverId: remote ? "srv_1" : null, environmentId: "env-1" };
      dokploy.compose = { ...placement, composeId: COMPOSE, appName: "shop", env: "" };
      if (sample.worker)
        dokploy.migration = {
          ...placement,
          composeId: "worker",
          appName: "shop-migrations",
          env: "",
        };
      dokploy.postgres = {
        ...placement,
        postgresId: POSTGRES,
        appName: "shop-db",
        dockerImage: `postgres:${sample.major}-alpine`,
        databasePassword: "fixture-only",
        applicationStatus: "done",
      };
      dokploy.domains = [{ host: HOST, https: true, enabled: true, serviceName: "app" }];
      if (sample.version === "0.8-workspace") {
        dokploy.schedules = [
          {
            ...savedCron,
            composeId: COMPOSE,
            scheduleId: "task-1",
            scheduleType: "compose",
            cronExpression: "0 5 * * *",
            serviceName: "app",
            shellType: "sh",
            timezone: "UTC",
            deployments: [],
          },
        ];
        dokploy.backups = [
          {
            backupId: "backup-1",
            enabled: false,
            postgresId: POSTGRES,
            destinationId: DESTINATION,
            schedule: "0 3 * * *",
            keepLatestCount: 7,
            database: "epsylon",
            prefix: "epsylon",
            databaseType: "postgres",
            backupType: "database",
          },
        ];
      }
      await verifyUpgrade(sample, "dokploy", dokploy.fetch, deployEnv(), remote);
      for (const call of dokploy.calls.filter((c) => c.method !== "GET")) {
        expect(["compose.update", "compose.saveEnvironment", "compose.deploy"]).toContain(
          call.procedure,
        );
        expect([COMPOSE, ...(sample.worker ? ["worker"] : [])]).toContain(call.body.composeId);
      }
      expect(dokploy.procedures().includes("server.one")).toBe(remote);
      expect(dokploy.procedures("POST").filter((p) => p.endsWith(".create"))).toEqual([]);
      const ids = sample.worker ? ["worker", COMPOSE] : [COMPOSE];
      expect(
        dokploy.calls.filter((c) => c.procedure === "compose.deploy").map((c) => c.body.composeId),
      ).toEqual([...ids, ...ids]);
    },
  );
});

describe("Dokploy deployment server selection (#213)", () => {
  function selected(serverId: string | null = "srv_1") {
    const manifest = postgresManifest();
    manifest.target = { dokploy: { apiUrl: null, composeId: null, serverId } };
    return manifest;
  }

  async function refused(manifest: ManifestV1, message: string) {
    const cwd = await project(manifest);
    const path = join(cwd, "epsylon.yaml");
    const before = readFileSync(path, "utf8");
    const result = await deploy(
      cwd,
      { json: true, wait: true },
      { DOKPLOY_SERVER_ID: "unrelated" },
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: "error",
      errors: [{ code: "DEPLOY_PREREQUISITE", message: expect.stringContaining(message) }],
    });
    expect(result.stdout).not.toContain(SECRET);
    expect(result.stdout).not.toContain(KEY);
    expect(dokploy.procedures("POST")).toEqual([]);
    expect(dokploy.procedures()).not.toContain("server.all");
    expect(readFileSync(path, "utf8")).toBe(before);
    return result.stdout;
  }

  it("keeps local null explicit and never needs server visibility", async () => {
    const result = await deploy(await project(selected(null)), {}, { DOKPLOY_SERVER_ID: "srv_1" });
    expect(result.code).toBe(0);
    expect(dokploy.procedures().slice(0, 2)).toEqual([
      "settings.isCloud",
      "settings.getWebServerSettings",
    ]);
    expect(dokploy.procedures().some((name) => name.startsWith("server."))).toBe(false);
    expect(dokploy.sent("compose.create")).not.toHaveProperty("serverId");
    expect(dokploy.sent("postgres.create")).not.toHaveProperty("serverId");
  });

  it.each([true, false])(
    "requires an explicit ID even with one server, cloud=%s",
    async (cloud) => {
      dokploy.cloud = cloud;
      dokploy.settings = { remoteServersOnly: true };
      for (const manifest of [sampleManifest(), selected(null)])
        await refused(manifest, "target.dokploy.serverId");
      expect(dokploy.procedures().includes("settings.getWebServerSettings")).toBe(!cloud);
      expect(dokploy.procedures()).not.toContain("server.one");
    },
  );

  it.each([
    [true, false],
    [false, true],
    [false, false],
  ])(
    "validates the exact server independently of the environment (cloud=%s, remoteOnly=%s)",
    async (cloud, remoteServersOnly) => {
      dokploy.cloud = cloud;
      dokploy.settings = { remoteServersOnly, secret: SECRET };
      const manifest = selected();
      const cwd = await project(manifest);
      const target = createTarget(manifest, { fetch: dokploy.fetch });
      const env = { ...deployEnv(), DOKPLOY_ENVIRONMENT_ID: "env-1", DOKPLOY_SERVER_ID: "other" };
      await target.validate({ cwd, manifest, env });
      expect(dokploy.calls.find((c) => c.procedure === "server.one")?.query).toEqual({
        serverId: "srv_1",
      });
      expect(dokploy.procedures().includes("settings.getWebServerSettings")).toBe(!cloud);
      await expect(
        target.validate({ cwd, manifest, env: { ...env, DOKPLOY_ENVIRONMENT_ID: "missing" } }),
      ).rejects.toThrow("DOKPLOY_ENVIRONMENT_ID");
      expect(dokploy.procedures("POST")).toEqual([]);
      expect(dokploy.calls.filter((c) => c.procedure === "server.one")).toHaveLength(2);
    },
  );

  it.each([
    [{ serverId: "other" }, "requested server"],
    [{ serverId: null }, "requested server"],
    [{ serverType: "build" }, "serverType deploy"],
    [{ serverStatus: "inactive" }, "must be active"],
    [{ serverStatus: null }, "must be active"],
  ] as const)("refuses unusable server metadata %j", async (fields, reason) => {
    Object.assign(dokploy.server, fields);
    await refused(selected(), reason);
    expect(dokploy.procedures()).not.toContain("project.all");
  });

  it.each([
    ["settings.isCloud", 200, "false", "no boolean"],
    ["settings.isCloud", 403, { message: SECRET }, "settings read permission"],
    ["settings.getWebServerSettings", 200, { remoteServersOnly: "false" }, "remoteServersOnly"],
    ["settings.getWebServerSettings", 200, null, "remoteServersOnly"],
    ["settings.getWebServerSettings", 403, { message: SECRET }, "settings read permission"],
    ["server.one", 404, { message: SECRET }, "visibility"],
    ["server.one", 200, null, "requested server"],
    ["server.one", 400, { message: SECRET }, "Could not verify"],
    ["server.one", 403, { message: SECRET }, "server read permission"],
    ["server.one", 401, { message: SECRET }, "server read permission"],
    ["server.one", 429, { message: SECRET }, "rate limited"],
  ] as const)(
    "fails safely on %s returning HTTP %i (case %#)",
    async (procedure, status, body, reason) => {
      dokploy.failures.set(procedure, { status, body });
      const result = await refused(selected(), reason);
      expect(result).toContain(procedure);
      expect(result).not.toContain("refused DOKPLOY_API_KEY");
      expect(dokploy.procedures().at(-1)).toBe(status === 401 ? "project.all" : procedure);
    },
  );

  it("rechecks an ambiguous 401 with a read and reports invalid credentials", async () => {
    for (const procedure of ["server.one", "project.all"])
      dokploy.failures.set(procedure, { status: 401, body: { message: SECRET } });
    await refused(selected(), "refused DOKPLOY_API_KEY");
    expect(dokploy.procedures().slice(-2)).toEqual(["server.one", "project.all"]);
  });

  it("rejects malformed IDs before any API call", async () => {
    const cwd = await project();
    const path = join(cwd, "epsylon.yaml");
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace("composeId: null", "composeId: null\n    serverId: 12e5"),
    );
    const result = await deploy(cwd, { json: true });
    expect(JSON.parse(result.stdout).errors).toMatchObject([
      { code: "MANIFEST_INVALID", path: "/target/dokploy/serverId" },
    ]);
    expect(dokploy.calls).toEqual([]);
  });
});

function remoteProject(manifest = postgresManifest()) {
  manifest.database.migrations = "prisma";
  manifest.target = {
    dokploy: { ...manifest.target.dokploy, apiUrl: null, composeId: null, serverId: "srv_1" },
  };
  dokploy.publicIp = WORKLOAD_IP;
  return project(manifest);
}

describe("Dokploy deployment preview and failure guidance", () => {
  it.each(["first", "update", "invalid"])("reads only during a %s preview", async (phase) => {
    const manifest = backupManifest();
    manifest.vercel.crons = [{ path: "/sync", schedule: "0 1 * * *" }];
    dokploy.cloud = true;
    const cwd = await remoteProject(manifest);
    if (phase === "update") {
      expect((await deploy(cwd, {})).code).toBe(0);
      dokploy.schedules.push({
        ...dokploy.schedules[0],
        name: "epsylon cron /old?token=synthetic-secret",
        scheduleId: "stale",
      });
    }
    if (phase === "invalid") dokploy.server.serverStatus = "inactive";
    dokploy.calls = [];
    const before = projectFiles(cwd);
    const result = await deploy(cwd, { dryRun: true, json: true });
    expect(dokploy.calls.every((c) => c.method === "GET" && Object.keys(c.body).length === 0)).toBe(
      true,
    );
    expect(dokploy.procedures()).not.toContain("compose.deploy");
    expect(projectFiles(cwd)).toEqual(before);
    const text = result.stdout + result.stderr + JSON.stringify(dokploy.calls);
    expect(text).not.toMatch(/synthetic-|hunter2|hello world|dokploy-api-key|postgres(ql)?:\/\//);
    if (phase === "invalid") {
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout).errors[0].code).toBe("DEPLOY_PREREQUISITE");
      return;
    }
    expect(result.code).toBe(0);
    const { data } = JSON.parse(result.stdout);
    expect(data).toMatchObject({
      dryRun: true,
      host: "dokploy",
      serverId: "srv_1",
      environment: "env-1",
    });
    expect(data.warnings).toEqual([]);
    for (const resource of ["application", "migration", "build"])
      expect(data.changes).toContainEqual(
        expect.objectContaining({ resource, action: phase === "first" ? "create" : "update" }),
      );
    for (const resource of ["domain", "database", "cron", "backup", "environment"])
      expect(data.changes).toContainEqual(
        expect.objectContaining({ resource, action: phase === "first" ? "create" : "unchanged" }),
      );
    expect(data.changes).toContainEqual(
      expect.objectContaining({ resource: "migration", action: "unknown" }),
    );
    if (phase === "update") {
      expect(data.changes).toContainEqual({ resource: "cron", action: "delete", detail: "/old" });
      expect(text).not.toContain(databasePassword());
    }
  });

  it("reports the local server and variable names without values", async () => {
    const result = await deploy(await project(), { dryRun: true });
    expect(result.stdout).toContain("server local");
    expect(result.stdout).toContain("API_SECRET");
    expect(result.stdout).not.toContain(SECRET);
    expect(dokploy.procedures("POST")).toEqual([]);
  });

  it("requires authentication and all required inputs even in a preview", async () => {
    const cwd = await project();
    for (const env of [
      { API_SECRET: "" },
      { DOKPLOY_API_KEY: "" },
      { DOKPLOY_API_KEY: "invalid-key" },
    ]) {
      const result = await deploy(cwd, { dryRun: true, json: true }, env);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout).errors[0].code).toBe("DEPLOY_PREREQUISITE");
      expect(result.stdout + result.stderr).not.toContain("invalid-key");
    }
    expect(dokploy.procedures("POST")).toEqual([]);
  });

  it("reports an omitted backup list as unknown instead of planning a duplicate", async () => {
    const cwd = await project(backupManifest());
    expect((await deploy(cwd, {})).code).toBe(0);
    dokploy.calls = [];
    dokploy.hideBackups = true;
    const result = await deploy(cwd, { dryRun: true, json: true });
    expect(result.code).toBe(0);
    const changes = JSON.parse(result.stdout).data.changes;
    expect(changes.filter((change: { resource: string }) => change.resource === "backup")).toEqual([
      expect.objectContaining({ action: "unknown" }),
    ]);
    expect(dokploy.procedures("POST")).toEqual([]);
  });

  it.each([true, false])(
    "uses only the failed deployment's logs or a safe fallback (json=%s)",
    async (json) => {
      const cwd = await project();
      dokploy.finalStatus = "error";
      for (const stage of ["startup", "denied", "nested"]) {
        if (stage === "denied")
          dokploy.failures.set("deployment.readLogs", { status: 403, body: nestedFailure });
        if (stage === "nested")
          dokploy.failures.set("compose.update", { status: 400, body: nestedFailure });
        const result = await deploy(cwd, { wait: true, json });
        expect(result.code).toBe(1);
        if (json) expect(JSON.parse(result.stdout).errors[0].code).toBe("DEPLOY_FAILED");
        const message = result.stdout + result.stderr;
        expect(message).not.toMatch(/synthetic-|hunter2|postgres(ql)?:\/\//);
        if (stage === "nested") expect(message).toContain("prisma generate");
        else {
          expect(message).toContain("Deployments tab in Dokploy");
          expect(message.includes("Startup failed")).toBe(stage === "startup");
          expect(dokploy.calls.at(-1)?.query.deploymentId).toBe(
            dokploy.deployments[0]?.deploymentId,
          );
        }
      }
    },
  );
});

describe("Dokploy workload placement (#214)", () => {
  it.each([
    [true, false],
    [false, true],
    [false, false],
  ])(
    "keeps all services together and gates web updates on migrations (cloud=%s, remoteOnly=%s)",
    async (cloud, remoteServersOnly) => {
      dokploy.cloud = cloud;
      dokploy.settings = { remoteServersOnly };
      dokploy.projects = 2;
      const cwd = await remoteProject();
      const path = join(cwd, "epsylon.yaml");
      const saved: unknown[] = [];
      dokploy.onCall = ({ procedure }) => {
        if (["postgres.deploy", "compose.update"].includes(procedure))
          saved.push(readManifestFile(path).target.dokploy);
      };
      const first = await deploy(
        cwd,
        { wait: true, json: true },
        { DOKPLOY_ENVIRONMENT_ID: "env-2" },
      );
      expect(first.code, first.stdout).toBe(0);
      const creates = dokploy.calls.filter(
        (c) => c.procedure === "compose.create" || c.procedure === "postgres.create",
      );
      expect(creates.map((c) => c.procedure)).toEqual([
        "postgres.create",
        "compose.create",
        "compose.create",
      ]);
      for (const call of creates)
        expect(call.body).toMatchObject({ environmentId: "env-2", serverId: "srv_1" });
      expect(saved).toMatchObject([
        { postgresId: POSTGRES },
        { postgresId: POSTGRES, migrationId: "worker" },
        { postgresId: POSTGRES, migrationId: "worker", composeId: COMPOSE, serverId: "srv_1" },
      ]);
      expect(readEnvText(String(dokploy.migration?.env)).get("DATABASE_URL")).toBe(
        variables().get("DATABASE_URL"),
      );
      expect(variables().get("DATABASE_URL")).toContain(String(dokploy.postgres?.appName));
      dokploy.calls = [];
      const again = await deploy(cwd, { wait: true, json: true });
      expect(again.code, again.stdout).toBe(0);
      expect(dokploy.procedures("POST")).not.toContain("compose.create");
      expect(dokploy.procedures("POST")).not.toContain("postgres.create");
      expect(
        dokploy.calls.filter((c) => c.procedure === "compose.deploy").map((c) => c.body.composeId),
      ).toEqual(["worker", COMPOSE]);
      const beforeWrites = dokploy.calls.slice(
        0,
        dokploy.calls.findIndex((c) => c.method === "POST"),
      );
      expect(
        beforeWrites.filter((c) => c.procedure === "compose.one").map((c) => c.query.composeId),
      ).toEqual([COMPOSE, "worker"]);
      expect(beforeWrites.some((c) => c.procedure === "postgres.one")).toBe(true);
      dokploy.calls = [];
      dokploy.finalStatus = "error";
      const failed = await deploy(cwd, { wait: true, json: true });
      expect(failed.code).toBe(1);
      expect(failed.stdout).toContain("Database migration failed");
      expect(JSON.parse(failed.stdout).data.diagnostic.stage).toBe("migration");
      expect(
        dokploy.calls.filter((c) => c.procedure === "compose.deploy").map((c) => c.body.composeId),
      ).toEqual(["worker"]);
      const log =
        first.stdout + again.stdout + failed.stdout + failed.stderr + readFileSync(path, "utf8");
      for (const secret of [SECRET, KEY, databasePassword(), "postgres://"])
        expect(log).not.toContain(secret);
    },
  );

  it.each([
    ["compose", "composeId", { serverId: "other" }],
    ["postgres", "postgresId", { serverId: null }],
    ["migration", "migrationId", { serverId: undefined }],
    ["compose", "composeId", { serverId: "" }],
    ["migration", "migrationId", { serverId: 42 }],
    ["postgres", "postgresId", { serverId: "not/an/id" }],
    ["migration", "migrationId", { environmentId: "env-2" }],
    ["postgres", "postgresId", { environmentId: undefined }],
    ["compose", "composeId", { composeId: "other" }],
    ["compose", "composeId", { environmentId: "hidden" }],
    ["compose", "composeId", null],
    ["postgres", "postgresId", null],
    ["migration", "migrationId", null],
  ] as const)(
    "checks saved %s before restarting the database (case %#)",
    async (resource, field, change) => {
      const cwd = await remoteProject();
      expect((await deploy(cwd, { wait: true })).code).toBe(0);
      const path = join(cwd, "epsylon.yaml");
      const before = readFileSync(path, "utf8");
      dokploy.postgres = { ...dokploy.postgres, applicationStatus: "idle" };
      dokploy[resource] = change === null ? null : { ...dokploy[resource], ...change };
      dokploy.calls = [];
      const result = await deploy(cwd, { wait: true, json: true });
      expect(JSON.parse(result.stdout).errors).toMatchObject([
        {
          code: "DEPLOY_PREREQUISITE",
          message: expect.stringContaining(`target.dokploy.${field}`),
        },
      ]);
      expect(dokploy.procedures("POST")).toEqual([]);
      expect(readFileSync(path, "utf8")).toBe(before);
    },
  );

  it("checks a changed environment and a changed manifest server without moving a service", async () => {
    const cwd = await remoteProject();
    expect((await deploy(cwd, { wait: true })).code).toBe(0);
    dokploy.calls = [];
    dokploy.projects = 2;
    expect((await deploy(cwd, {}, { DOKPLOY_ENVIRONMENT_ID: "env-2" })).stderr).toContain(
      "target.dokploy.composeId",
    );
    const path = join(cwd, "epsylon.yaml");
    const manifest = readManifestFile(path);
    if (manifest.target.dokploy) manifest.target.dokploy.serverId = "srv_2";
    dokploy.server.serverId = "srv_2";
    writeManifestFile(path, manifest);
    expect((await deploy(cwd, {})).stderr).toContain("migrate separately");
    expect(dokploy.procedures("POST")).toEqual([]);
  });

  it.each([
    ["database", "postgresId", "postgres.create"],
    ["migration", "migrationId", "compose.create"],
    ["application", "composeId", "compose.create"],
  ] as const)(
    "stops immediately on a misplaced new %s and records its ID for recovery",
    async (resource, field, procedure) => {
      const cwd = await remoteProject();
      dokploy.createdPlacement[resource] = { serverId: "wrong" };
      const result = await deploy(cwd, { wait: true, json: true });
      expect(result.code).toBe(1);
      expect(result.stdout).toContain(`target.dokploy.${field}`);
      expect(dokploy.procedures("POST").at(-1)).toBe(procedure);
      expect(readManifestFile(join(cwd, "epsylon.yaml")).target.dokploy?.[field]).toBeTruthy();
      dokploy.calls = [];
      expect((await deploy(cwd, {})).code).toBe(1);
      expect(dokploy.procedures("POST")).toEqual([]);
    },
  );

  it("never duplicates a creation whose response contained an ID but lacked other fields", async () => {
    const cwd = await remoteProject();
    dokploy.createdPlacement.database = { databasePassword: null };
    const result = await deploy(cwd, { wait: true });
    expect(result.code).toBe(1);
    expect(readManifestFile(join(cwd, "epsylon.yaml")).target.dokploy?.postgresId).toBe(POSTGRES);
    expect(dokploy.procedures("POST")).toEqual(["postgres.create"]);
    dokploy.calls = [];
    const retry = await deploy(cwd, { wait: true });
    expect(retry.stderr).toContain("target.dokploy.postgresId");
    expect(dokploy.procedures("POST")).toEqual([]);
  });

  it("checks disabled workers before any local change and never assumes missing placement means local", async () => {
    const manifest = postgresManifest();
    manifest.database.migrations = "prisma";
    const cwd = await project(manifest);
    expect((await deploy(cwd, { wait: true })).code).toBe(0);
    const path = join(cwd, "epsylon.yaml");
    const saved = readManifestFile(path);
    saved.database.migrations = null;
    writeManifestFile(path, saved);
    delete dokploy.migration?.serverId;
    dokploy.calls = [];
    expect((await deploy(cwd, {})).stderr).toContain("target.dokploy.migrationId");
    expect(dokploy.procedures("POST")).toEqual([]);
  });

  it("redacts remote error bodies and stops before writes on inaccessible saved IDs", async () => {
    const cwd = await remoteProject();
    await deploy(cwd, { wait: true });
    dokploy.calls = [];
    dokploy.failures.set("postgres.one", { status: 403, body: { message: SECRET } });
    const denied = await deploy(cwd, { json: true });
    expect(denied.stdout).toContain("target.dokploy.postgresId");
    expect(denied.stdout).not.toContain(SECRET);
    expect(dokploy.procedures("POST")).toEqual([]);
  });

  it("stops a previously local deployment when the panel starts requiring a server", async () => {
    const manifest = postgresManifest();
    const cwd = await project(manifest);
    expect((await deploy(cwd, {})).code).toBe(0);
    const before = projectFiles(cwd);
    dokploy.calls = [];
    dokploy.cloud = true;
    const result = await deploy(cwd, {});
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("target.dokploy.serverId");
    expect(projectFiles(cwd)).toEqual(before);
    expect(dokploy.procedures("POST")).toEqual([]);
  });
});

describe("epsylon deploy on Dokploy (#163)", () => {
  it("uses the nested app and migration Compose files in a workspace", async () => {
    const manifest = postgresManifest();
    manifest.project.root = "apps/web";
    manifest.database.migrations = "drizzle";
    const cwd = await project(manifest);
    const result = await deploy(cwd, { wait: true });
    expect(result.code).toBe(0);
    expect(dokploy.compose?.composePath).toBe("apps/web/.epsylon/docker-compose.yml");
    expect(dokploy.migration?.composePath).toBe("apps/web/.epsylon/docker-compose.migrate.yml");
  });

  it("gates first and subsequent Dokploy web deployments on the migration result", async () => {
    const manifest = postgresManifest();
    manifest.database.migrations = "drizzle";
    const cwd = await project(manifest);
    for (const first of [true, false]) {
      dokploy.calls = [];
      const result = await deploy(cwd, { wait: true });
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(
        dokploy.calls.filter((c) => c.procedure === "compose.deploy").map((c) => c.body.composeId),
      ).toEqual(["worker", COMPOSE]);
      expect(dokploy.calls.filter((c) => c.procedure === "compose.create")).toHaveLength(
        first ? 2 : 0,
      );
      expect(dokploy.compose?.autoDeploy).toBe(false);
      expect(dokploy.migration?.autoDeploy).toBe(false);
      expect(dokploy.migration?.composePath).toBe(".epsylon/docker-compose.migrate.yml");
      const env = readEnvText(String(dokploy.migration?.env));
      expect(env.get("DATABASE_URL")).toBe(variables().get("DATABASE_URL"));
      expect(env.has("API_SECRET")).toBe(false);
      expect(dokploy.domains).toHaveLength(1);
    }
    dokploy.calls = [];
    dokploy.finalStatus = "error";
    const failed = await deploy(cwd, { wait: true, json: true });
    expect(failed.code).not.toBe(0);
    expect(failed.stdout).toContain("Database migration failed");
    expect(failed.stdout + failed.stderr).not.toContain(databasePassword());
    expect(failed.stdout + failed.stderr).not.toContain("postgres://");
    expect(
      dokploy.calls.filter((c) => c.procedure === "compose.deploy").map((c) => c.body.composeId),
    ).toEqual(["worker"]);
  });

  it("times out before the web rollout, reuses the saved job and hides raw host errors", async () => {
    const manifest = postgresManifest();
    manifest.database.migrations = "drizzle";
    const cwd = await project(manifest);
    dokploy.finalStatus = "running";
    const failure = await deploy(cwd, { wait: true, timeout: "2" });
    expect(failure.code).not.toBe(0);
    expect(failure.stderr).toContain("timed out");
    expect(dokploy.compose).toBeNull();
    expect(readManifestFile(join(cwd, "epsylon.yaml")).target.dokploy).toMatchObject({
      postgresId: POSTGRES,
      migrationId: "worker",
      composeId: null,
    });
    dokploy.failures.set("compose.deploy", {
      status: 400,
      body: { message: "postgres://epsylon:rawsecret@db/epsylon" },
    });
    const retry = await deploy(cwd, { wait: true, json: true });
    expect(retry.code).not.toBe(0);
    expect(retry.stdout + retry.stderr).not.toMatch(/postgres:|rawsecret/);
    expect(dokploy.compose).toBeNull();
    dokploy.failures.clear();
    dokploy.finalStatus = "done";
    expect((await deploy(cwd, { wait: true })).code).toBe(0);
    expect(dokploy.calls.filter((c) => c.procedure === "compose.create")).toHaveLength(2);
  });

  it("creates the application, sends variables and the domain, then deploys", async () => {
    const cwd = await project();
    const result = await deploy(cwd, {});
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`Created Dokploy application ${COMPOSE}.`);
    expect(result.stdout).toContain("Started Dokploy deployment dep-1.");
    expect(result.stdout).toContain("Saved target.dokploy.composeId in epsylon.yaml.");

    expect(dokploy.procedures("POST")).toEqual([
      "compose.create",
      "compose.update",
      "compose.saveEnvironment",
      "domain.create",
      "compose.deploy",
    ]);
    expect(dokploy.sent("compose.create")).toEqual({
      name: "Shop App",
      appName: "shop-app",
      environmentId: "env-1",
      composeType: "docker-compose",
      sourceType: "git",
    });
    expect(dokploy.sent("compose.update")).toMatchObject({
      composeId: COMPOSE,
      customGitUrl: "https://github.com/example/shop",
      customGitBranch: "main",
      customGitSSHKeyId: null,
      composePath: ".epsylon/docker-compose.yml",
    });
    expect(dokploy.sent("domain.create")).toEqual({
      composeId: COMPOSE,
      serviceName: "app",
      host: HOST,
      port: 3000,
      domainType: "compose",
      https: true,
      certificateType: "letsencrypt",
    });
    expect(Object.fromEntries(readEnvText(String(dokploy.compose?.env)))).toEqual({
      API_SECRET: SECRET,
      SITE: "hello world",
    });
  });

  it("saves the id in quotes, changes nothing else, and prints no secret", async () => {
    const cwd = await project();
    const before = readFileSync(join(cwd, "epsylon.yaml"), "utf8");
    const result = await deploy(cwd, { json: true });
    const after = readFileSync(join(cwd, "epsylon.yaml"), "utf8");
    expect(after).toBe(before.replace("composeId: null", `composeId: "${COMPOSE}"`));
    expect(readManifestFile(join(cwd, "epsylon.yaml")).target.dokploy?.composeId).toBe(COMPOSE);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: "success",
      data: {
        host: "dokploy",
        serviceUuid: COMPOSE,
        created: true,
        url: `https://${HOST}`,
        deploymentUuid: "dep-1",
        database: null,
        backup: null,
      },
    });
    for (const text of [result.stdout, result.stderr, after]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(KEY);
    }
  });

  it("updates the application, keeps variables added by hand, and adds no second domain", async () => {
    const cwd = await project();
    await deploy(cwd, {});
    if (dokploy.compose !== null) {
      dokploy.compose.env = `# mine\nHAND_ADDED=1\n${String(dokploy.compose.env)}`;
    }
    dokploy.calls = [];
    const result = await deploy(cwd, {}, { SITE: "changed" });
    expect(result.stdout).toContain(`Updated Dokploy application ${COMPOSE}.`);
    expect(result.stdout).toContain("Started Dokploy deployment dep-2.");
    expect(dokploy.procedures("POST")).toEqual([
      "compose.update",
      "compose.saveEnvironment",
      "compose.deploy",
    ]);
    expect(String(dokploy.compose?.env)).toMatch(/^# mine\nHAND_ADDED=1\n/);
    expect(readEnvText(String(dokploy.compose?.env)).get("SITE")).toBe("changed");

    dokploy.calls = [];
    await deploy(cwd, {}, { SITE: "changed" });
    expect(dokploy.procedures("POST")).toEqual(["compose.update", "compose.deploy"]);
  });

  it("stops before any change when another service has the hostname", async () => {
    dokploy.otherDomains = [
      { host: HOST, serviceOwnerId: "other", serviceName: "blog", projectName: "site" },
    ];
    const cwd = await project();
    const refused = await deploy(cwd, {});
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(`${HOST} is used by blog (site)`);
    expect(refused.stderr).toContain("--take-over-domain");
    expect(dokploy.procedures("POST")).toEqual([]);

    const forced = await deploy(cwd, { takeOverDomain: true });
    expect(forced.code).toBe(0);
    expect(forced.stderr).toContain("can receive all the traffic");
    expect(dokploy.procedures("POST")).toContain("domain.create");
  });

  it.each([
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the value Compose would expand
    ["${HOME}/x", "contains"],
    ["two\r\nlines", "carriage return"],
  ])("refuses the value %j by name", async (value, reason) => {
    const result = await deploy(await project(), {}, { API_SECRET: value });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("API_SECRET");
    expect(result.stderr).toContain(reason);
    expect(result.stderr).not.toContain(value);
    expect(dokploy.calls).toEqual([]);
  });

  it("refuses Dokploy Cloud, a wrong key, several projects and a remote server", async () => {
    const cwd = await project();
    dokploy.cloud = true;
    expect((await deploy(cwd, {})).stderr).toContain("Dokploy Cloud");
    dokploy.cloud = false;
    dokploy.apiKey = "another";
    expect((await deploy(cwd, {})).stderr).toContain("refused DOKPLOY_API_KEY");
    dokploy.apiKey = KEY;
    dokploy.projects = 2;
    const several = await deploy(cwd, {});
    expect(several.stderr).toContain("DOKPLOY_ENVIRONMENT_ID");
    expect(several.stderr).toContain("project 2 / production (env-2)");
    expect(dokploy.procedures("POST")).toEqual([]);
    await deploy(cwd, {}, { DOKPLOY_ENVIRONMENT_ID: "env-2" });
    expect(dokploy.sent("compose.create")).toMatchObject({ environmentId: "env-2" });

    dokploy.compose = { ...dokploy.compose, serverId: "srv" };
    expect((await deploy(cwd, {})).stderr).toContain("remote server");
  });

  it("does not blame the key when Dokploy only deploys to remote servers", async () => {
    dokploy.failures.set("compose.create", {
      status: 401,
      body: { message: "You need to use a server to create a compose", code: "UNAUTHORIZED" },
    });
    const result = await deploy(await project(), {});
    expect(result.stderr).toContain("only deploys to remote servers");
    expect(result.stderr).not.toContain("refused DOKPLOY_API_KEY");
    expect(dokploy.procedures("POST")).toEqual(["compose.create"]);
  });

  it("saves the id of an application created before a failure, without the sent values", async () => {
    dokploy.failures.set("compose.saveEnvironment", {
      status: 400,
      body: {
        message: `Input validation failed: ${SECRET}`,
        data: {
          zodError: { fieldErrors: { env: [`received ${SECRET}`], [SECRET]: ["sensitive"] } },
        },
      },
    });
    const cwd = await project();
    const result = await deploy(cwd, {});
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Dokploy API 400 on compose.saveEnvironment");
    expect(result.stderr).toContain("(env)");
    expect(result.stderr).toContain("Saved target.dokploy.composeId");
    expect(result.stderr).not.toContain(SECRET);
    expect(readManifestFile(join(cwd, "epsylon.yaml")).target.dokploy?.composeId).toBe(COMPOSE);
  });

  it("clones a private repository over SSH", async () => {
    await deploy(await project(), {}, { DOKPLOY_SSH_KEY_ID: "key-1" });
    expect(dokploy.sent("compose.update")).toMatchObject({
      customGitUrl: "git@github.com:example/shop.git",
      customGitSSHKeyId: "key-1",
    });
    const withoutKey = await deploy(
      await project(),
      {},
      { EPSYLON_GIT_REPOSITORY: "git@github.com:example/shop.git" },
    );
    expect(withoutKey.stderr).toContain("DOKPLOY_SSH_KEY_ID");
  });

  it("refuses a Compose file generated for Coolify", async () => {
    const cwd = await project();
    const manifest = sampleManifest();
    manifest.target = { coolify: { apiUrl: null, teamSlug: null, applicationUuid: null } };
    const dokployManifest = readManifestFile(join(cwd, "epsylon.yaml"));
    writeManifestFile(join(cwd, "epsylon.yaml"), manifest);
    await runPlan({ cwd }, capture().io);
    expect(readFileSync(join(cwd, ".epsylon/docker-compose.yml"), "utf8")).toContain(
      "context: .\n",
    );
    writeManifestFile(join(cwd, "epsylon.yaml"), dokployManifest);
    const result = await deploy(cwd, {});
    expect(result.stderr).toContain('must be ".." so Dokploy builds');
    expect(result.stderr).toContain("epsylon plan");
  });

  it("generates the Valkey password once", async () => {
    const manifest = sampleManifest();
    manifest.vercel.vendorServices = [{ package: "@vercel/kv", impact: "blocking" }];
    const cwd = await project(manifest);
    const first = await deploy(cwd, {});
    const password = readEnvText(String(dokploy.compose?.env)).get("KV_PASSWORD");
    expect(password).toMatch(/^[0-9a-f]{64}$/);
    expect(first.stdout + first.stderr).not.toContain(password);
    await deploy(cwd, {});
    expect(readEnvText(String(dokploy.compose?.env)).get("KV_PASSWORD")).toBe(password);
  });
});

describe("Postgres on Dokploy (#164)", () => {
  it("keeps local shell settings out and accepts an explicit timezone from the file (#194)", async () => {
    const manifest = postgresManifest();
    manifest.environment.variables.push(
      { name: "TZ", required: false, secret: false },
      { name: "HTTPS_PROXY", required: false, secret: true },
      { name: "PORT", required: true, secret: false },
      { name: "ARCJET_KEY", required: false, secret: true },
    );
    const cwd = await project(manifest);
    const envFile = join(cwd, ".env.production");
    writeFileSync(envFile, "TZ=UTC\nARCJET_KEY=\nPORT=9999\n");
    const result = await deploy(cwd, { envFile }, { TZ: "local", HTTPS_PROXY: "local-proxy" });
    expect(result.code).toBe(0);
    expect(variables().get("TZ")).toBe("UTC");
    for (const name of ["HTTPS_PROXY", "PORT", "ARCJET_KEY"])
      expect(variables().has(name)).toBe(false);
    expect(readFileSync(join(cwd, ".epsylon/docker-compose.yml"), "utf8")).toContain(
      "ARCJET_KEY:\n",
    );
    expect((await deploy(cwd, {}, { API_SECRET: "" })).stderr).toContain("API_SECRET");
  });

  it("sets direct aliases on create and restores missing aliases without touching a replica (#195)", async () => {
    const manifest = postgresManifest();
    const aliases = ["DATABASE_URL_UNPOOLED", "DIRECT_DATABASE_URL", "DIRECT_URL"];
    manifest.database.postgres.hints.envVarNames.push(...aliases, "POSTGRES_REPLICA_URL");
    for (const name of aliases)
      manifest.environment.variables.push({ name, required: false, secret: true });
    const cwd = await project(manifest);
    const envFile = join(cwd, ".env.production");
    writeFileSync(envFile, "DIRECT_URL=postgres://old\n");
    const result = await deploy(cwd, { envFile, json: true });
    expect(JSON.parse(result.stdout).data.envFile.setByDeploy).toEqual(["DIRECT_URL"]);
    const url = variables().get("DATABASE_URL");
    expect(url).toBeTruthy();
    for (const name of aliases) expect(variables().get(name)).toBe(url);
    expect(variables().has("POSTGRES_REPLICA_URL")).toBe(false);
    if (dokploy.compose)
      dokploy.compose.env = String(dokploy.compose.env).replace(/^DIRECT_URL=.*$/m, "DIRECT_URL=");
    const before = await status(cwd, { drift: true, json: true });
    expect(JSON.parse(before.stdout).data.drift.items).toMatchObject([
      { kind: "variable-missing", item: "DIRECT_URL" },
    ]);
    expect((await deploy(cwd, {})).code).toBe(0);
    expect(variables().get("DIRECT_URL")).toBe(url);
    expect((await status(cwd, { drift: true, strict: true })).code).toBe(0);
    expect(before.stdout + result.stdout + result.stderr).not.toContain(databasePassword());
  });

  it("selects Postgres 18 on Dokploy and never starts or changes a mismatched database", async () => {
    const manifest = postgresManifest();
    manifest.database.postgres.major = 18;
    const cwd = await project(manifest);
    expect((await deploy(cwd, {})).code).toBe(0);
    expect(dokploy.sent("postgres.create")?.dockerImage).toBe("postgres:18-alpine");
    expect((await deploy(cwd, {})).code).toBe(0);
    dokploy.postgres = {
      ...dokploy.postgres,
      dockerImage: "postgres:17.2",
      applicationStatus: "idle",
    };
    dokploy.calls = [];
    const result = await deploy(cwd, { json: true });
    expect(result.code).not.toBe(0);
    expect(result.stdout).toContain("uses Postgres 17");
    expect(dokploy.procedures("POST")).toHaveLength(0);
    const drift = await status(cwd, { json: true, drift: true, strict: true });
    expect(drift.code).toBe(1);
    expect(JSON.parse(drift.stdout).data.drift.items).toContainEqual(
      expect.objectContaining({ kind: "database-version", item: POSTGRES }),
    );
    expect(drift.stdout).not.toContain(databasePassword());
  });

  it("creates a private database, starts it, and gives the application its connection", async () => {
    const cwd = await project(postgresManifest());
    const result = await deploy(cwd, {});
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(`Created Dokploy database ${POSTGRES}.`);
    expect(result.stdout).toContain("Saved target.dokploy.postgresId in epsylon.yaml.");
    expect(dokploy.procedures("POST")).toEqual([
      "postgres.create",
      "postgres.deploy",
      "compose.create",
      "compose.update",
      "compose.saveEnvironment",
      "domain.create",
      "compose.deploy",
    ]);
    expect(dokploy.sent("postgres.create")).toMatchObject({
      name: "Shop App-postgres",
      appName: "shop-app-postgres",
      environmentId: "env-1",
      databaseName: "epsylon",
      databaseUser: "epsylon",
      dockerImage: "postgres:16-alpine",
    });
    const password = databasePassword();
    expect(password).toMatch(/^[0-9a-f]{64}$/);
    const url = `postgres://epsylon:${password}@shop-app-postgres-d4e5f6:5432/epsylon`;
    expect(Object.fromEntries(variables())).toEqual({
      API_SECRET: SECRET,
      SITE: "hello world",
      DATABASE_URL: url,
      PGHOST: "shop-app-postgres-d4e5f6",
      POSTGRES_URL: url,
    });
    const saved = readFileSync(join(cwd, "epsylon.yaml"), "utf8");
    expect(saved).toContain(`composeId: "${COMPOSE}"\n    postgresId: "${POSTGRES}"`);
    expect(saved + result.stdout).not.toContain(password);
  });

  it("leaves an existing database alone and sets only the connection variables that are missing", async () => {
    const cwd = await project(postgresManifest());
    await deploy(cwd, {});
    const url = variables().get("DATABASE_URL");
    if (dokploy.compose !== null) {
      dokploy.compose.env = String(dokploy.compose.env)
        .replace(/^DATABASE_URL=.*\n/m, "")
        .replace(/^PGHOST=.*$/m, "PGHOST=set-by-hand");
    }
    dokploy.calls = [];
    const result = await deploy(cwd, { json: true });
    expect(JSON.parse(result.stdout).data.database).toEqual({
      uuid: POSTGRES,
      action: "unchanged",
    });
    expect(dokploy.procedures("POST")).toEqual([
      "compose.update",
      "compose.saveEnvironment",
      "compose.deploy",
    ]);
    expect(variables().get("DATABASE_URL")).toBe(url);
    expect(variables().get("PGHOST")).toBe("set-by-hand");
    expect(result.stdout + result.stderr).not.toContain(databasePassword());
  });

  it("starts again a database whose start failed, and saves its id", async () => {
    dokploy.failures.set("postgres.deploy", {
      status: 500,
      body: { message: "Error on deploy postgres", code: "INTERNAL_SERVER_ERROR" },
    });
    const cwd = await project(postgresManifest());
    const failed = await deploy(cwd, {});
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain(`Dokploy database ${POSTGRES} did not start`);
    expect(failed.stderr).toContain("Saved target.dokploy.postgresId");
    expect(failed.stderr).not.toContain(databasePassword());
    expect(dokploy.compose).toBeNull();

    dokploy.failures.clear();
    dokploy.postgres = { ...dokploy.postgres, applicationStatus: "error" };
    dokploy.calls = [];
    expect((await deploy(cwd, {})).code).toBe(0);
    expect(dokploy.procedures("POST")).not.toContain("postgres.create");
    expect(dokploy.procedures("POST")).toContain("postgres.deploy");
    expect(variables().has("DATABASE_URL")).toBe(true);
  });

  it("saves both ids when a step after both creations fails", async () => {
    dokploy.failures.set("compose.saveEnvironment", { status: 400, body: { message: "no" } });
    const cwd = await project(postgresManifest());
    expect((await deploy(cwd, {})).code).toBe(1);
    expect(readManifestFile(join(cwd, "epsylon.yaml")).target.dokploy).toMatchObject({
      composeId: COMPOSE,
      postgresId: POSTGRES,
    });
  });

  it("stops before any change when the database is gone or published", async () => {
    const cwd = await project(postgresManifest());
    await deploy(cwd, {});
    dokploy.calls = [];
    dokploy.postgres = { ...dokploy.postgres, externalPort: 5433 };
    expect((await deploy(cwd, {})).stderr).toContain("is published on port 5433");
    dokploy.postgres = null;
    expect((await deploy(cwd, {})).stderr).toContain(`Dokploy database ${POSTGRES}`);
    expect(dokploy.procedures("POST")).toEqual([]);
  });

  it("refuses a connection value from the shell, and ignores --create-database", async () => {
    const cwd = await project(postgresManifest());
    const supplied = await deploy(cwd, {}, { DATABASE_URL: "postgres://elsewhere" });
    expect(supplied.stderr).toContain("for the Dokploy Postgres it keeps");
    expect(dokploy.calls).toEqual([]);
    expect((await deploy(cwd, { createDatabase: true })).code).toBe(0);
  });
});

describe("remote Dokploy jobs (#216)", () => {
  const options = { wait: true, json: true };
  function jobs() {
    const manifest = backupManifest();
    manifest.vercel.crons = [{ path: "/api/tick", schedule: "0 5 * * *" }];
    return remoteProject(manifest);
  }
  const writes = () => dokploy.procedures("POST").filter((p) => /^(schedule|backup)\./.test(p));

  it.each([true, false])(
    "keeps the original jobs on Postgres and web across edits and retries (cloud=%s)",
    async (cloud) => {
      dokploy.cloud = cloud;
      const cwd = await jobs();
      const first = await deploy(cwd, options);
      expect(first.code, first.stdout).toBe(0);
      expect(writes()).toEqual(["backup.create", "schedule.create"]);
      expect(dokploy.sent("backup.create")).toMatchObject({
        postgresId: POSTGRES,
        destinationId: DESTINATION,
      });
      expect(dokploy.sent("schedule.create")).toMatchObject({
        composeId: COMPOSE,
        serviceName: "app",
        timezone: "UTC",
      });
      expect(dokploy.calls.find((c) => c.procedure === "schedule.list")?.query).toEqual({
        id: COMPOSE,
        scheduleType: "compose",
      });
      expect(dokploy.migration).toMatchObject({ composeId: "worker", serverId: "srv_1" });
      for (const resource of [dokploy.compose, dokploy.postgres])
        expect(resource?.serverId).toBe("srv_1");
      const path = join(cwd, "epsylon.yaml");
      const manifest = readManifestFile(path);
      const backup = manifest.target.dokploy?.backup;
      if (!backup) throw new Error("Missing test backup");
      backup.schedule = "0 1 * * *";
      backup.keepLast = 4;
      manifest.vercel.crons = [{ path: "/api/tick", schedule: "0 6 * * *" }];
      writeManifestFile(path, manifest);
      dokploy.calls = [];
      const edited = await deploy(cwd, options);
      expect(edited.code, edited.stdout).toBe(0);
      expect(writes()).toEqual(["backup.update", "schedule.update"]);
      expect(dokploy.sent("backup.update")).toMatchObject({
        backupId: "backup-1",
        destinationId: DESTINATION,
        keepLatestCount: 4,
        schedule: backup.schedule,
      });
      expect(dokploy.sent("schedule.update")).toMatchObject({
        scheduleId: "schedule-1",
        composeId: COMPOSE,
        cronExpression: "0 6 * * *",
      });
      dokploy.calls = [];
      const again = await deploy(cwd, options);
      expect(again.code, again.stdout).toBe(0);
      expect(writes()).toEqual([]);
      expect(dokploy.backups).toMatchObject([{ postgresId: POSTGRES, backupId: "backup-1" }]);
      expect(dokploy.schedules).toMatchObject([{ composeId: COMPOSE, scheduleId: "schedule-1" }]);
      const run = {
        deploymentId: "run",
        status: "done",
        title: SECRET,
        createdAt: "2026-12-24T06:00:00Z",
      };
      dokploy.backupRuns = [run];
      dokploy.schedules = dokploy.schedules.map((s) => ({ ...s, deployments: [run] }));
      const report = await status(
        cwd,
        { drift: true, json: true, strict: true },
        { DOKPLOY_DOMAIN: HOST },
      );
      expect(report.code, report.stdout).toBe(0);
      expect(JSON.parse(report.stdout).data.backup.lastRun.status).toBe("success");
      expect(report.stdout).not.toContain(SECRET);
      expect(dokploy.procedures().some((p) => p.startsWith("destination."))).toBe(false);
    },
  );

  it.each(["backup.update", "schedule.update"])(
    "keeps duplicate cleanup pending when %s is denied",
    async (procedure) => {
      const cwd = await jobs();
      expect((await deploy(cwd, options)).code).toBe(0);
      if (procedure === "backup.update") {
        const current = { ...dokploy.backups[0], keepLatestCount: 1 };
        dokploy.backups = [current, { ...current, backupId: "second" }];
      } else {
        const current = { ...dokploy.schedules[0], cronExpression: "0 2 * * *" };
        dokploy.schedules = [current, { ...current, scheduleId: "second" }];
      }
      dokploy.calls = [];
      dokploy.failures.set(procedure, { status: 403, body: { message: SECRET } });
      const result = await deploy(cwd, options);
      expect(result.code).toBe(1);
      expect(result.stdout).not.toContain(SECRET);
      expect(writes()).toEqual([procedure]);
      dokploy.failures.clear();
      expect((await deploy(cwd, options)).code).toBe(0);
      expect(dokploy.backups).toHaveLength(1);
      expect(dokploy.schedules).toHaveLength(1);
    },
  );

  it.each(["compose", "postgres"] as const)(
    "refuses all writes after the saved %s moves",
    async (resource) => {
      const cwd = await jobs();
      expect((await deploy(cwd, options)).code).toBe(0);
      Object.assign(dokploy[resource] ?? {}, { serverId: "other" });
      dokploy.calls = [];
      expect((await deploy(cwd, options)).code).toBe(1);
      expect(dokploy.procedures("POST")).toEqual([]);
    },
  );

  it.each(["postgresId", "composeId", "scheduleType", "duplicate", "omitted", "incomplete"])(
    "refuses ambiguous job lists (%s) before updating or pruning jobs",
    async (field) => {
      const cwd = await jobs();
      expect((await deploy(cwd, options)).code).toBe(0);
      dokploy.calls = [];
      if (field === "postgresId")
        dokploy.backups.push({ ...dokploy.backups[0], backupId: "foreign", postgresId: SECRET });
      else if (field === "duplicate") dokploy.schedules.push({ ...dokploy.schedules[0] });
      else if (field === "omitted")
        dokploy.failures.set("postgres.one", { status: 200, body: dokploy.postgres });
      else if (field === "incomplete") dokploy.schedules.push({ name: SECRET });
      else
        dokploy.schedules.push({ ...dokploy.schedules[0], scheduleId: "foreign", [field]: SECRET });
      const result = await deploy(cwd, options);
      expect(result.code, result.stdout).toBe(1);
      expect(result.stdout).not.toContain(SECRET);
      expect(writes()).toEqual([]);
    },
  );

  it.each([
    ["backup.create", 403],
    ["schedule.create", 401],
    ["backup.create", 501],
    ["schedule.list", 405],
    ["schedule.create", 404],
  ] as const)(
    "explains %s HTTP %i without disclosing response values or replaying writes",
    async (procedure, status) => {
      const cwd = await jobs();
      dokploy.failures.set(procedure, {
        status,
        body: { message: `${SECRET} ${KEY}`, command: SECRET },
      });
      const result = await deploy(cwd, options);
      expect(result.code).toBe(1);
      const out = result.stdout + result.stderr;
      expect(out).toContain(procedure);
      expect(out).toContain(status === 401 || status === 403 ? "permissions" : "supports");
      for (const value of [SECRET, KEY, databasePassword()]) expect(out).not.toContain(value);
      expect(dokploy.procedures().filter((p) => p === procedure)).toHaveLength(1);
      if (procedure.startsWith("backup"))
        expect(dokploy.procedures()).not.toContain("compose.create");
      else expect(out).toContain("schedules for vercel.crons were not synced");
      dokploy.failures.clear();
      expect((await deploy(cwd, options)).code).toBe(0);
      expect(dokploy.backups).toHaveLength(1);
      expect(dokploy.schedules).toHaveLength(1);
    },
  );
});

describe.each([true, false])("backup safety (#245, Cloud=%s)", (cloud) => {
  const options = { json: true };
  const old = "* * * * *";
  const next = "0 3 * * *";
  const writes = () => dokploy.calls.filter((c) => c.procedure === "backup.update");
  async function setup() {
    dokploy.cloud = cloud;
    const cwd = await remoteProject(backupManifest());
    expect((await deploy(cwd, options)).code).toBe(0);
    await operatorEdit(true, old);
    dokploy.calls = [];
    return cwd;
  }

  async function operatorEdit(enabled: boolean, schedule: string) {
    const response = await dokploy.fetch("https://dokploy.example.com/api/backup.update", {
      method: "POST",
      headers: { "x-api-key": KEY },
      body: JSON.stringify({
        ...dokploy.backups[0],
        metadata: null,
        serviceName: null,
        enabled,
        schedule,
      }),
    });
    expect(response.ok).toBe(true);
  }

  it("reconciles an accepted create after the verification read was denied", async () => {
    dokploy.cloud = cloud;
    const cwd = await remoteProject(backupManifest());
    dokploy.onCall = ({ procedure }) => {
      if (procedure === "backup.create")
        dokploy.failures.set("postgres.one", { status: 403, body: { message: SECRET } });
    };
    const failed = await deploy(cwd, options);
    expect(failed.code).toBe(1);
    expect(failed.stdout).toContain("permissions");
    expect(failed.stdout).not.toContain(SECRET);
    expect(dokploy.compose).toBeNull();
    delete dokploy.onCall;
    dokploy.failures.clear();
    const retry = await deploy(cwd, options);
    expect(retry.code, retry.stdout).toBe(0);
    expect(JSON.parse(retry.stdout).data.backup).toMatchObject({
      uuid: "backup-1",
      action: "unchanged",
    });
    expect(dokploy.procedures().filter((p) => p === "backup.create")).toHaveLength(1);
    expect(dokploy.backups).toHaveLength(1);
  });

  it("never interprets a missing enabled flag as a pause", async () => {
    const cwd = await setup();
    delete dokploy.backups[0]?.enabled;
    expect((await deploy(cwd, options)).code).toBe(1);
    expect(dokploy.procedures("POST")).toEqual([]);
  });

  it("reports a combined edit as unverified even when the API matches the manifest", async () => {
    const cwd = await setup();
    await operatorEdit(false, next);
    expect(dokploy.timers.get("backup-1")).toBe(old);
    dokploy.backupRuns = [
      { deploymentId: "late", status: "done", createdAt: "2026-12-26T22:30:04Z", title: SECRET },
    ];
    const report = await status(cwd, options);
    expect(JSON.parse(report.stdout).data.backup).toMatchObject({
      enabled: false,
      schedule: next,
      lastRun: { status: "success" },
      executionWarning: expect.stringContaining("two old schedule intervals"),
    });
    expect(report.stdout).not.toContain(SECRET);
    expect((await status(cwd, {})).stderr).toContain("Execution is unverified");
    dokploy.calls = [];
    const result = await deploy(cwd, options);
    expect(JSON.parse(result.stdout).data.backup).toMatchObject({
      action: "unchanged",
      executionWarning: expect.stringContaining("original expression"),
    });
    expect(writes()).toHaveLength(0);
    // Without the old expression only the operator can stop this timer.
    await operatorEdit(false, old);
    expect(dokploy.timers.size).toBe(0);
  });

  it("confirms a pause separately, verifies the edit and preserves a manual resume", async () => {
    const cwd = await setup();
    await operatorEdit(false, old);
    dokploy.calls = [];
    const preview = await deploy(cwd, { dryRun: true });
    expect(preview.stderr).toContain("Execution is unverified");
    expect(dokploy.procedures("POST")).toEqual([]);
    const result = await deploy(cwd, {});
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toContain("Execution is unverified");
    const common = {
      backupId: "backup-1",
      enabled: false,
      destinationId: DESTINATION,
      database: "epsylon",
      keepLatestCount: 7,
    };
    expect(writes().map((c) => c.body)).toMatchObject([
      { ...common, schedule: old },
      { ...common, schedule: next },
    ]);
    expect(dokploy.backups).toMatchObject([{ ...common, postgresId: POSTGRES, schedule: next }]);
    expect(dokploy.timers.size).toBe(0);
    await operatorEdit(true, next);
    dokploy.calls = [];
    expect((await deploy(cwd, options)).code).toBe(0);
    expect(writes()).toHaveLength(0);
    expect(dokploy.timers.get("backup-1")).toBe(next);
  });

  it.each(["concurrent", "permission", "missing", "readback", "retention"] as const)(
    "stops before rollout on %s and reconciles the same job on retry",
    async (failure) => {
      const cwd = await setup();
      await operatorEdit(false, old);
      dokploy.calls = [];
      let reads = 0;
      dokploy.onCall = ({ procedure }) => {
        if (procedure === "postgres.one") {
          reads++;
          if (reads === 2 && failure === "concurrent") {
            Object.assign(dokploy.backups[0] ?? {}, { enabled: true });
            dokploy.timers.set("backup-1", old);
          }
          if (reads === 2 && failure === "missing") dokploy.hideBackups = true;
          if (reads === 3 && failure === "readback")
            dokploy.failures.set("postgres.one", { status: 403, body: { message: SECRET } });
          if (reads === 4 && failure === "retention")
            Object.assign(dokploy.backups[0] ?? {}, { keepLatestCount: 2 });
        }
        if (procedure === "backup.update" && failure === "permission" && writes().length === 2)
          dokploy.failures.set(procedure, { status: 403, body: { message: SECRET } });
      };
      const result = await deploy(cwd, options);
      expect(result.code).toBe(1);
      expect(result.stdout).not.toContain(SECRET);
      expect(result.stdout).toMatch(/permissions|enabled state/);
      expect(dokploy.procedures("POST")).toEqual(
        Array(
          failure === "concurrent" || failure === "missing" ? 0 : failure === "readback" ? 1 : 2,
        ).fill("backup.update"),
      );
      delete dokploy.onCall;
      dokploy.hideBackups = false;
      dokploy.failures.clear();
      expect((await deploy(cwd, options)).code).toBe(0);
      expect(dokploy.procedures("POST")).not.toContain("backup.create");
      expect(dokploy.backups).toMatchObject([
        {
          backupId: "backup-1",
          postgresId: POSTGRES,
          destinationId: DESTINATION,
          schedule: next,
          keepLatestCount: 7,
          enabled: failure === "concurrent",
        },
      ]);
      expect(dokploy.timers.get("backup-1")).toBe(failure === "concurrent" ? next : undefined);
    },
  );
});

describe("backups on Dokploy (#164)", () => {
  it("creates the schedule before it touches the application", async () => {
    const cwd = await project(backupManifest());
    const result = await deploy(cwd, { json: true });
    expect(JSON.parse(result.stdout).data.backup).toEqual({
      uuid: "backup-1",
      storage: DESTINATION,
      schedule: "0 3 * * *",
      action: "created",
      deleted: [],
    });
    expect(dokploy.procedures("POST").slice(0, 4)).toEqual([
      "postgres.create",
      "postgres.deploy",
      "backup.create",
      "compose.create",
    ]);
    expect(dokploy.sent("backup.create")).toEqual({
      postgresId: POSTGRES,
      destinationId: DESTINATION,
      schedule: "0 3 * * *",
      keepLatestCount: 7,
      database: "epsylon",
      prefix: "epsylon",
      databaseType: "postgres",
      backupType: "database",
      enabled: true,
    });
    expect(dokploy.procedures().filter((name) => name.startsWith("destination."))).toEqual([]);
  });

  it("updates it, keeps a pause and the user's own settings, and removes a duplicate", async () => {
    const cwd = await project(backupManifest());
    await deploy(cwd, {});
    const [first] = dokploy.backups;
    dokploy.backups = [
      { ...first, enabled: false, prefix: "moved", schedule: "0 1 * * *" },
      { ...first, backupId: "twin" },
      { ...first, backupId: "theirs", destinationId: "dest_2" },
    ];
    const result = await deploy(cwd, { json: true });
    expect(JSON.parse(result.stdout).data.backup).toMatchObject({
      action: "updated",
      deleted: ["twin"],
    });
    expect(dokploy.backups).toMatchObject([
      { backupId: "backup-1", enabled: false, prefix: "moved", schedule: "0 3 * * *" },
      { backupId: "theirs", schedule: "0 3 * * *" },
    ]);
    const again = await deploy(cwd, { json: true });
    expect(JSON.parse(again.stdout).data.backup.action).toBe("unchanged");
  });

  it("stops before the application on an unknown destination", async () => {
    const manifest = backupManifest();
    Object.assign(manifest.target.dokploy?.backup ?? {}, { destinationId: "nope" });
    const result = await deploy(await project(manifest), {});
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('No Dokploy S3 destination has the id "nope"');
    expect(result.stderr).toContain("Saved target.dokploy.postgresId");
    expect(dokploy.compose).toBeNull();
  });

  it.each([
    [{ schedule: "@daily" }, "not five cron fields"],
    [{ schedule: "0 3 * * ?!" }, "not a cron expression"],
    [{ keepLast: 0 }, "keepLast must be"],
  ])("refuses the block %j before any call", async (change, message) => {
    const manifest = backupManifest();
    Object.assign(manifest.target.dokploy?.backup ?? {}, change);
    const result = await deploy(await project(manifest), {});
    expect(result.stderr).toContain(message);
    expect(dokploy.calls).toEqual([]);
  });

  it("refuses a bucket that is not declared in the EU", async () => {
    const outside = backupManifest();
    outside.compliance.backup = { destinationRegion: "us-east-1" };
    expect((await deploy(await project(outside), {})).stderr).toContain("is not in the EU");
    const missing = backupManifest();
    delete missing.compliance.backup;
    expect((await deploy(await project(missing), {})).stderr).toContain(
      "target.dokploy.backup is set, but compliance.backup.destinationRegion is not",
    );
    expect(dokploy.calls).toEqual([]);
  });

  it("shows the database and the last run in status", async () => {
    const cwd = await project(backupManifest());
    await deploy(cwd, {});
    expect((await status(cwd, {})).stdout).toContain("never ran");
    dokploy.backupRuns = [
      { deploymentId: "r1", title: "", status: "done", createdAt: "2026-12-17T03:00:00.000Z" },
    ];
    const human = await status(cwd, {});
    expect(human.stdout).toContain(`Database ${POSTGRES} (Shop App-postgres): done\n`);
    expect(human.stdout).toContain(
      `Backup backup-1 (0 3 * * *) to S3 storage ${DESTINATION}: last run success at 2026-12-17T03:00:00.000Z`,
    );
    const json = await status(cwd, { json: true });
    expect(JSON.parse(json.stdout).data.backup.lastRun).toEqual({
      status: "success",
      size: null,
      createdAt: "2026-12-17T03:00:00.000Z",
      key: null,
    });
    expect(human.stdout + json.stdout).not.toContain(databasePassword());

    dokploy.backups = [];
    expect((await status(cwd, {})).stdout).toContain("no schedule in Dokploy");
    dokploy.postgres = null;
    expect((await status(cwd, {})).stderr).toContain(`Dokploy database ${POSTGRES}`);
  });
});

describe("vercel.crons on Dokploy (#165)", () => {
  it("creates one UTC schedule per cron after the deployment, without the secret", async () => {
    const cwd = await project(cronManifest(["/api/a", "0 5 * * *"], ["/api/b?x=1", "*/5 * * * *"]));
    const result = await deploy(cwd, { json: true });
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout).data.crons).toEqual({
      tasks: [
        { path: "/api/a", schedule: "0 5 * * *", taskUuid: "schedule-1", action: "created" },
        { path: "/api/b?x=1", schedule: "*/5 * * * *", taskUuid: "schedule-2", action: "created" },
      ],
      warnings: [],
    });
    expect(dokploy.procedures("POST").slice(-3)).toEqual([
      "compose.deploy",
      "schedule.create",
      "schedule.create",
    ]);
    expect(dokploy.schedules[0]).toMatchObject({
      name: "epsylon cron /api/a",
      cronExpression: "0 5 * * *",
      command: `wget -q -O /dev/null --header="Authorization: Bearer $CRON_SECRET" 'http://127.0.0.1:3000/api/a'`,
      scheduleType: "compose",
      composeId: COMPOSE,
      serviceName: "app",
      shellType: "sh",
      timezone: "UTC",
      enabled: true,
    });
  });

  it("updates, keeps a pause, deletes what is gone and leaves the user's schedules", async () => {
    const cwd = await project(cronManifest(["/api/a", "0 5 * * *"], ["/api/b", "0 6 * * *"]));
    await deploy(cwd, {});
    const [a, b] = dokploy.schedules;
    dokploy.schedules = [
      { ...a, enabled: false, cronExpression: "0 1 * * *" },
      { ...b, timezone: null },
      { ...a, scheduleId: "twin" },
      { ...a, scheduleId: "gone", name: "epsylon cron /api/old" },
      { ...a, scheduleId: "theirs", name: "nightly report" },
    ];
    const result = await deploy(cwd, { json: true });
    const { tasks } = JSON.parse(result.stdout).data.crons;
    expect(
      tasks.map((task: { taskUuid: string; action: string }) => [task.taskUuid, task.action]),
    ).toEqual([
      ["schedule-1", "updated"],
      ["schedule-2", "unchanged"],
      ["twin", "deleted"],
      ["gone", "deleted"],
    ]);
    expect(dokploy.schedules).toMatchObject([
      { scheduleId: "schedule-1", enabled: false, cronExpression: "0 5 * * *" },
      { scheduleId: "schedule-2" },
      { scheduleId: "theirs", name: "nightly report" },
    ]);
  });

  it("refuses a schedule Dokploy would accept and never run", async () => {
    const result = await deploy(await project(cronManifest(["/api/a", "0 5 * * ?"])), {});
    expect(result.stderr).toContain(
      'Cron /api/a: the schedule "0 5 * * ?" is not a cron expression',
    );
    expect(dokploy.calls).toEqual([]);
  });

  it("names the deployment when the sync fails, and saves the application", async () => {
    dokploy.failures.set("schedule.create", { status: 400, body: { message: "no" } });
    const cwd = await project(cronManifest(["/api/a", "0 5 * * *"]));
    const result = await deploy(cwd, {});
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Deployment dep-1 started, but the schedules");
    expect(readManifestFile(join(cwd, "epsylon.yaml")).target.dokploy?.composeId).toBe(COMPOSE);
  });

  it("shows the last run and the failures in a row in status", async () => {
    const cwd = await project(cronManifest(["/api/a", "0 5 * * *"]));
    await deploy(cwd, {});
    expect((await status(cwd, {})).stdout).toContain(
      "Cron /api/a (0 5 * * *): enabled, last run never",
    );
    const run = (status: string) => ({ deploymentId: status, title: "", status, createdAt: "x" });
    dokploy.schedules = dokploy.schedules.map((schedule) => ({
      ...schedule,
      deployments: [run("error"), run("error"), run("done"), run("error")],
    }));
    expect((await status(cwd, {})).stdout).toContain(
      "Cron /api/a (0 5 * * *): enabled, last run failed, 2 failed runs in a row",
    );
  });
});

describe("Dokploy workload status (#215)", () => {
  const options = { probe: true, drift: true, json: true, strict: true };
  const env = { DOKPLOY_DOMAIN: HOST };

  it.each([true, false])(
    "probes only the live workload, keeps the public HTTPS name and reports all placements (cloud=%s)",
    async (cloud) => {
      dokploy.cloud = cloud;
      const cwd = await remoteProject();
      expect((await deploy(cwd, { wait: true })).code).toBe(0);
      dokploy.calls = [];
      const result = await status(
        cwd,
        { ...options, probePath: "/api/ready", expectStatus: "200" },
        env,
      );
      expect(result.code, result.stdout).toBe(0);
      const { data } = JSON.parse(result.stdout);
      expect(data.placements).toEqual(
        ["application", "database", "migration"].map((resource, index) => ({
          resource,
          id: [COMPOSE, POSTGRES, "worker"][index],
          expectedServerId: "srv_1",
          observedServerId: "srv_1",
        })),
      );
      expect(data.drift).toEqual({ items: [], skipped: [] });
      expect(data.probe).toMatchObject({
        hostname: HOST,
        path: "/api/ready",
        expectedStatuses: [200],
        server: { source: "server", host: WORKLOAD_IP },
        ok: true,
      });
      expect(dokploy.dns).toEqual([HOST, WORKLOAD_IP]);
      expect(dokploy.https).toEqual([HOST]);
      expect(dokploy.procedures().filter((p) => p === "server.one")).toHaveLength(1);
      expect(dokploy.procedures()).not.toContain("settings.getWebServerSettings");
      const human = await status(cwd, { probe: true });
      expect(human.stdout).toContain(`Dokploy server ${WORKLOAD_IP}`);
      expect(human.stdout).toContain("separate ingress");
      dokploy.publicIp = API_IP;
      const wrong = await status(cwd, options, env);
      expect(wrong.code).toBe(1);
      expect(JSON.parse(wrong.stdout)).toMatchObject({
        errors: [{ code: "PROBE_FAILED" }],
        data: { probe: { pointsToServer: false, https: { status: 200 } } },
      });
      expect(dokploy.procedures("POST")).toEqual([]);
      for (const secret of [SECRET, KEY, databasePassword()])
        expect(result.stdout + human.stdout + wrong.stdout).not.toContain(secret);
    },
  );

  it("uses live placement during drift even when the manifest says local", async () => {
    const cwd = await remoteProject();
    await deploy(cwd, { wait: true });
    const path = join(cwd, "epsylon.yaml");
    const manifest = readManifestFile(path);
    if (manifest.target.dokploy) delete manifest.target.dokploy.serverId;
    writeManifestFile(path, manifest);
    dokploy.calls = [];
    const result = await status(cwd, options, env);
    expect(result.code).toBe(1);
    const { data, errors } = JSON.parse(result.stdout);
    expect(errors).toMatchObject([
      { code: "DRIFT_DETECTED", message: expect.stringContaining("migrate separately") },
    ]);
    expect(data.drift.items).toMatchObject(
      [COMPOSE, POSTGRES, "worker"].map((item) => ({
        kind: "server-mismatch",
        item,
        expectedServerId: null,
        observedServerId: "srv_1",
      })),
    );
    expect(data.probe.ok).toBe(true);
    expect(dokploy.dns).not.toContain("dokploy.example.com");
    const human = await status(cwd, { drift: true }, env);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain(`database ${POSTGRES} expected local, observed srv_1`);
    expect(dokploy.procedures("POST")).toEqual([]);
  });

  it("does not substitute the manifest server for another live server", async () => {
    const cwd = await remoteProject();
    await deploy(cwd, { wait: true });
    dokploy.compose = { ...dokploy.compose, serverId: "actual" };
    dokploy.server.serverId = "actual";
    dokploy.server.ipAddress = "10.20.1.1";
    dokploy.calls = [];
    const result = await status(cwd, options, env);
    const { data, errors } = JSON.parse(result.stdout);
    expect(data.probe.server).toMatchObject({
      host: "10.20.1.1",
      note: expect.stringContaining("private address"),
    });
    expect(data.drift.items).toMatchObject([
      { item: COMPOSE, expectedServerId: "srv_1", observedServerId: "actual" },
    ]);
    expect(errors.map((e: { code: string }) => e.code)).toEqual(["PROBE_FAILED", "DRIFT_DETECTED"]);
    expect(dokploy.calls.find((c) => c.procedure === "server.one")?.query).toEqual({
      serverId: "actual",
    });
  });

  it.each(["no placement", "malformed", "no IP", "bad IP", "inaccessible", "wrong ID"])(
    "reports unverifiable metadata without probing the control plane (%s)",
    async (kind) => {
      const cwd = await remoteProject();
      await deploy(cwd, { wait: true });
      if (kind === "no placement") delete dokploy.compose?.serverId;
      if (kind === "malformed") dokploy.compose = { ...dokploy.compose, serverId: false };
      if (kind === "no IP") delete dokploy.server.ipAddress;
      if (kind === "bad IP") dokploy.server.ipAddress = "https://secret.example";
      if (kind === "inaccessible")
        dokploy.failures.set("server.one", { status: 403, body: { message: SECRET } });
      if (kind === "wrong ID") dokploy.server.serverId = "other";
      dokploy.calls = [];
      const result = await status(cwd, options, env);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        errors: [{ code: "PROBE_FAILED" }],
        data: {
          probe: {
            ok: false,
            server: { source: "unavailable", addresses: [] },
            https: { status: 200 },
          },
          drift: {
            items: [],
            skipped: expect.arrayContaining([expect.stringContaining("unverifiable")]),
          },
        },
      });
      expect(dokploy.dns).toEqual([HOST]);
      expect(dokploy.https).toEqual([HOST]);
      expect(result.stdout).not.toContain(SECRET);
      expect(result.stdout).not.toContain("secret.example");
      expect((await status(cwd, { drift: true, strict: true }, env)).code).toBe(0);
      expect(dokploy.procedures("POST")).toEqual([]);
    },
  );

  it("does not compare DNS to the API host when Cloud returns an inconsistent local null", async () => {
    const cwd = await project();
    await deploy(cwd, {});
    dokploy.cloud = true;
    const result = await status(cwd, options, env);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).data.probe.server.source).toBe("unavailable");
    expect(dokploy.dns).toEqual([HOST]);
  });

  it("preserves verifiable drift when a worker disappears and Postgres placement is unreadable", async () => {
    const cwd = await remoteProject();
    await deploy(cwd, { wait: true });
    dokploy.migration = null;
    delete dokploy.postgres?.serverId;
    dokploy.compose = { ...dokploy.compose, serverId: null };
    const result = await status(cwd, { drift: true, json: true }, env);
    expect(result.code).toBe(0);
    const { data } = JSON.parse(result.stdout);
    expect(data.drift.items).toMatchObject([{ item: COMPOSE, observedServerId: null }]);
    expect(data.drift.skipped).toEqual([
      expect.stringContaining("database"),
      expect.stringContaining("migration"),
    ]);
    expect(data.placements[1]).not.toHaveProperty("observedServerId");
  });
});

describe("epsylon status --drift on Dokploy (#165)", () => {
  const env = { DOKPLOY_DOMAIN: HOST };

  function everything(): ManifestV1 {
    const manifest = backupManifest();
    manifest.vercel.crons = [{ path: "/api/a", schedule: "0 5 * * *" }];
    return manifest;
  }

  it("finds nothing after a deploy, and changes nothing", async () => {
    const cwd = await project(everything());
    await deploy(cwd, {});
    dokploy.calls = [];
    const result = await status(cwd, { drift: true, strict: true }, env);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Drift: none.");
    expect(result.code).toBe(0);
    expect(dokploy.procedures("POST")).toEqual([]);
  });

  it("reports every kind of difference by name, then nothing after deploy", async () => {
    const cwd = await project(everything());
    await deploy(cwd, {});
    if (dokploy.compose !== null) {
      dokploy.compose.env = String(dokploy.compose.env)
        .replace(/^API_SECRET=.*\n/m, "")
        .replace(/^DATABASE_URL=.*$/m, "DATABASE_URL=");
    }
    dokploy.domains = [{ host: "old.example.com", https: true, enabled: true, serviceName: "app" }];
    dokploy.schedules = dokploy.schedules.flatMap((schedule) => [
      { ...schedule, cronExpression: "0 1 * * *", timezone: "Europe/Paris", enabled: false },
      { ...schedule, scheduleId: "old", name: "epsylon cron /api/old" },
      { ...schedule, scheduleId: "theirs", name: "nightly report" },
    ]);
    dokploy.backups = dokploy.backups.map((backup) => ({
      ...backup,
      keepLatestCount: 3,
      enabled: false,
    }));
    dokploy.postgres = { ...dokploy.postgres, externalPort: 5433 };
    const result = await status(cwd, { drift: true, strict: true, json: true }, env);
    expect(result.code).toBe(1);
    const { data, errors } = JSON.parse(result.stdout);
    expect(errors).toMatchObject([{ code: "DRIFT_DETECTED" }]);
    expect(
      data.drift.items.map(({ kind, item }: { kind: string; item: string }) => [kind, item]),
    ).toEqual([
      ["variable-missing", "API_SECRET"],
      ["variable-missing", "DATABASE_URL"],
      ["domain-missing", HOST],
      ["domain-extra", "https://old.example.com"],
      ["cron-changed", "/api/a"],
      ["cron-disabled", "/api/a"],
      ["cron-extra", "/api/old"],
      ["database-public", POSTGRES],
      ["backup-changed", "backup-1"],
      ["backup-disabled", "backup-1"],
    ]);
    expect(result.stdout).toContain("time zone Europe/Paris, not UTC");
    expect(result.stdout).toContain("keeps 3 dumps, not 7");
    expect(result.stdout).not.toContain(SECRET);
    expect(result.stdout).not.toContain(databasePassword());
  });

  it("reports what is gone, and skips domains without DOKPLOY_DOMAIN", async () => {
    const cwd = await project(everything());
    await deploy(cwd, {});
    dokploy.schedules = [];
    dokploy.backups = [];
    const missing = await status(cwd, { drift: true });
    expect(missing.code).toBe(0);
    expect(missing.stdout).toContain("cron-missing: No scheduled task for cron /api/a.");
    expect(missing.stdout).toContain(`backup-missing: No backup schedule of database ${POSTGRES}`);
    expect(missing.stdout).toContain("skipped domains: DOKPLOY_DOMAIN is not set");
  });

  it("reports a Postgres that was detected after the last deploy", async () => {
    const cwd = await project();
    await deploy(cwd, {});
    const manifest = postgresManifest();
    manifest.target = readManifestFile(join(cwd, "epsylon.yaml")).target;
    writeManifestFile(join(cwd, "epsylon.yaml"), manifest);
    expect((await status(cwd, { drift: true }, env)).stdout).toContain(
      "database-missing: Postgres was detected but no Dokploy database is saved.",
    );
  });
});

describe("following a Dokploy deployment", () => {
  it("checks remote workload placement and never falls back to the control plane", async () => {
    const cwd = await remoteProject();
    const health = fakeHealth(200);
    health.probe.resolve = async (name) => [name === HOST ? WORKLOAD_IP : name];
    const result = await deploy(cwd, { ...healthFlags, json: true }, {}, health.probe);
    expect(result.code, result.stdout).toBe(0);
    expect(JSON.parse(result.stdout).data.health.probe.server.host).toBe(WORKLOAD_IP);
    expect(health.calls.map((c) => c.hostname)).toEqual([HOST]);
  });

  it("uses the new Dokploy Compose ID on first deploy and retries only the route", async () => {
    const health = fakeHealth(500, 200);
    const result = await deploy(await project(), healthFlags, {}, health.probe);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Deployment dep-1 finished.");
    expect(result.stdout).toContain("Health check: ready (2 attempts)");
    expect(result.stdout).toContain("GET /api/ready");
    expect(health.calls).toEqual(
      [7000, 2000].map((timeout) => ({ hostname: HOST, timeout, path: "/api/ready" })),
    );
    expect(dokploy.procedures().filter((p) => p === "compose.deploy")).toHaveLength(1);
    expect(dokploy.procedures()).not.toContain("deployment.readLogs");
  });

  it.each(diagnosticCases)(
    "bounds Dokploy health retries and classifies %s",
    async (log, stage, step) => {
      dokploy.log = `${log}\\n${sensitiveLog}`;
      if (log === "denied")
        dokploy.failures.set("deployment.readLogs", {
          status: 401,
          body: { logs: "P1001", message: sensitiveLog },
        });
      const health = fakeHealth(500);
      const result = await deploy(
        await project(),
        { ...healthFlags, json: true },
        {},
        health.probe,
      );
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        errors: [{ code: "PROBE_FAILED" }],
        data: {
          deploymentUuid: "dep-1",
          serviceUuid: COMPOSE,
          wait: { deploymentStatus: "finished" },
          health: { attempts: 2, outcome: "failed", probe: { https: { status: 500 } } },
          diagnostic: {
            stage,
            evidence: expect.stringContaining("HTTP 500"),
            nextStep: expect.stringContaining(step),
          },
        },
      });
      expect(result.stdout + result.stderr).not.toMatch(
        /hunter2|synthetic-|private-value|postgresql:|dokploy-api-key|APP_SECRET/,
      );
      expect(
        dokploy.calls.filter((c) => c.procedure === "deployment.readLogs").map((c) => c.query),
      ).toEqual([{ deploymentId: "dep-1", tail: "100" }]);
      expect(dokploy.procedures().filter((p) => p === "compose.deploy")).toHaveLength(1);
    },
  );

  it("rejects invalid health options before any Dokploy call and skips a failed release", async () => {
    const cwd = await project();
    const health = fakeHealth(200);
    for (const options of invalidHealthOptions) {
      const result = await deploy(cwd, { ...options, json: true }, {}, health.probe);
      expect(JSON.parse(result.stdout).errors[0].code).toBe("DEPLOY_PREREQUISITE");
    }
    expect(dokploy.calls).toHaveLength(0);
    dokploy.finalStatus = "error";
    const failed = await deploy(cwd, { ...healthFlags, json: true }, {}, health.probe);
    expect(JSON.parse(failed.stdout)).toMatchObject({
      errors: [{ code: "DEPLOY_FAILED" }],
      data: {
        deploymentUuid: "dep-1",
        health: { outcome: "not-run" },
        wait: { deploymentStatus: "failed" },
        diagnostic: { stage: "startup" },
      },
    });
    expect(health.calls).toHaveLength(0);
  });

  it("finds it by its new id and waits for the URL", async () => {
    dokploy.queueReads = 4;
    const result = await deploy(await project(), { wait: true });
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Deployment dep-1 finished.");
    expect(result.stdout).toContain(`https://${HOST} answered HTTP 200.`);
  });

  it("reports a failed build", async () => {
    dokploy.finalStatus = "error";
    const result = await deploy(await project(), { wait: true });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Dokploy deployment dep-1 ended as failed.");
  });

  it("says that the deployment is queued, and fails with --wait", async () => {
    dokploy.queueReads = 10_000;
    const cwd = await project();
    const queued = await deploy(cwd, {});
    expect(queued.code).toBe(0);
    expect(queued.stdout).toContain("Queued a Dokploy deployment.");

    const waited = await deploy(cwd, { wait: true, timeout: "60" });
    expect(waited.code).toBe(1);
    expect(waited.stderr).toContain("did not start the deployment within 60 s");
  });

  it("does not guess between deployments started together", async () => {
    dokploy.concurrent = 1;
    const result = await deploy(await project(), {});
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("cannot tell which one is its own");
  });
});

describe("epsylon status on Dokploy", () => {
  it("shows the application, its domains and its last deployment", async () => {
    const cwd = await project();
    await deploy(cwd, {});
    dokploy.calls = [];
    const human = await status(cwd, {});
    expect(human.stderr).toBe("");
    expect(human.stdout).toBe(
      `Dokploy application ${COMPOSE}.\nDomains: https://${HOST}\nLast deployment: dep-1 (finished, 2026-12-16T10:00:00.000Z)\n`,
    );
    expect(dokploy.procedures("POST")).toEqual([]);
    const json = JSON.parse((await status(cwd, { json: true })).stdout);
    expect(json.data).toMatchObject({ host: "dokploy", applicationUuid: COMPOSE });
  });

  it("probes against the Dokploy URL's host", async () => {
    const cwd = await project();
    await deploy(cwd, {});
    const result = await status(cwd, { probe: true });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Server (Dokploy URL host dokploy.example.com): 203.0.113.7");
  });

  it("explains a missing id and a deleted application", async () => {
    const cwd = await project();
    expect((await status(cwd, {})).stderr).toContain("target.dokploy.composeId is not set");
    await deploy(cwd, {});
    dokploy.compose = null;
    expect((await status(cwd, {})).stderr).toContain(
      `Dokploy application ${COMPOSE} was not found`,
    );
  });
});

function variables(): Map<string, string> {
  return readEnvText(String(dokploy.compose?.env));
}

function databasePassword(): string {
  return String(dokploy.postgres?.databasePassword);
}

function postgresManifest(): ManifestV1 {
  const manifest = sampleManifest();
  manifest.database.postgres = {
    detected: true,
    hints: { envVarNames: ["DATABASE_URL", "PGHOST", "POSTGRES_URL"] },
  };
  manifest.environment.variables.push({ name: "DATABASE_URL", required: true, secret: true });
  return manifest;
}

function cronManifest(...crons: [path: string, schedule: string][]): ManifestV1 {
  const manifest = sampleManifest();
  manifest.vercel.crons = crons.map(([path, schedule]) => ({ path, schedule }));
  return manifest;
}

function backupManifest(): ManifestV1 {
  const manifest = postgresManifest();
  manifest.compliance.backup = { destinationRegion: "fr-par" };
  manifest.target = {
    dokploy: {
      apiUrl: null,
      composeId: null,
      backup: { destinationId: DESTINATION, schedule: "0 3 * * *", keepLast: 7 },
    },
  };
  return manifest;
}

async function project(manifest = sampleManifest()): Promise<string> {
  const cwd = mkdtempSync(join(tmpdir(), "epsylon-dokploy-"));
  writeManifestFile(join(cwd, "epsylon.yaml"), manifest);
  expect(await runPlan({ cwd }, capture().io)).toBe(0);
  return cwd;
}

function deployEnv() {
  return {
    DOKPLOY_URL: "https://dokploy.example.com",
    DOKPLOY_API_KEY: KEY,
    DOKPLOY_DOMAIN: HOST,
    EPSYLON_GIT_REPOSITORY: "https://github.com/example/shop",
    EPSYLON_GIT_BRANCH: "main",
    API_SECRET: SECRET,
    SITE: "hello world",
  };
}

async function deploy(
  cwd: string,
  options: Partial<Parameters<typeof runDeploy>[0]>,
  env: NodeJS.ProcessEnv = {},
  probe?: ProbeDependencies,
) {
  const output = capture();
  let now = 0;
  const code = await runDeploy({ cwd, ...options }, output.io, {
    fetch: dokploy.fetch,
    env: { ...deployEnv(), ...env },
    ...(probe ? { probe } : {}),
    clock: {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
  });
  return { code, ...output.read() };
}

async function status(
  cwd: string,
  options: Partial<Parameters<typeof runStatus>[0]>,
  env: NodeJS.ProcessEnv = {},
) {
  const output = capture();
  const code = await runStatus({ cwd, ...options }, output.io, {
    fetch: dokploy.fetch,
    env: { DOKPLOY_URL: "https://dokploy.example.com", DOKPLOY_API_KEY: KEY, ...env },
    probe: {
      resolve: async (name) => {
        dokploy.dns.push(name);
        return [name === HOST ? dokploy.publicIp : name === "dokploy.example.com" ? API_IP : name];
      },
      https: async (name) => {
        dokploy.https.push(name);
        return {
          status: 200,
          certificate: { issuer: "Test", validTo: null, valid: true, error: null },
        };
      },
    },
  });
  return { code, ...output.read() };
}

function capture() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      writeOut: (text: string) => {
        stdout += text;
      },
      writeErr: (text: string) => {
        stderr += text;
      },
    },
    read: () => ({ stdout, stderr }),
  };
}

function sampleManifest(): ManifestV1 {
  return manifestV1Schema.parse({
    schemaVersion: 1,
    project: { name: "Shop App", root: "." },
    stack: { framework: "nextjs", nextVersion: "16.0.0", packageManager: "pnpm" },
    database: { postgres: { detected: false, hints: { envVarNames: [] } } },
    environment: {
      variables: [
        { name: "API_SECRET", required: true, secret: true },
        { name: "SITE", required: true, secret: false },
      ],
    },
    compliance: { hosting: { region: "FR" } },
    vercel: {
      projectDetected: true,
      crons: [],
      edge: { edgeRoutes: [], middleware: false },
      images: { usesNextImage: false },
      cache: { isrSignals: [], unstableCache: false },
      vendorServices: [],
      routing: { redirects: [], headers: [] },
    },
    target: { dokploy: { apiUrl: null, composeId: null } },
  });
}
