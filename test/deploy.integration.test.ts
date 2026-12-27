import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { generateDockerFiles } from "../src/generators/docker.js";
import { writeManifestFile } from "../src/manifest/document.js";
import { coolifyBlock } from "../src/manifest/host.js";
import { type ManifestV1, manifestV1Schema } from "../src/manifest/schema.js";
import { cronTaskSpecs, syncCronTasks } from "../src/targets/coolify/crons.js";
import { CoolifyClient, CoolifyTarget } from "../src/targets/coolify/index.js";

/**
 * Hits a real Coolify only when a person opts in (issue #74). `pnpm test:coolify` sets
 * EPSYLON_COOLIFY_INTEGRATION=1; the rest comes from the environment:
 *
 * - COOLIFY_URL, COOLIFY_TOKEN: enough for the read-only test.
 * - EPSYLON_INTEGRATION_DOMAIN, EPSYLON_GIT_REPOSITORY, EPSYLON_GIT_BRANCH: the lifecycle test.
 *   The domain must be dedicated to this test: a create takes the hostname over
 *   (force_domain_override), so COOLIFY_DOMAIN of a real application is never used. The branch
 *   must already hold `.epsylon/` with a Compose service named `app` (the dogfood app does).
 * - COOLIFY_PROJECT_UUID / COOLIFY_SERVER_UUID when the token sees several.
 *
 * The lifecycle test creates an application, updates it, and deletes it, even when an
 * assertion fails. The token needs the read, write, deploy, and delete permissions; the test
 * checks `delete` first and creates nothing without it. It never prints the token or a secret.
 */
const env = process.env;
const optedIn = env.EPSYLON_COOLIFY_INTEGRATION === "1";
const hasApi = filled(env.COOLIFY_URL) && filled(env.COOLIFY_TOKEN);
const hasSource =
  filled(env.EPSYLON_INTEGRATION_DOMAIN) &&
  filled(env.EPSYLON_GIT_REPOSITORY) &&
  filled(env.EPSYLON_GIT_BRANCH);
/** The environment `deploy` sees: COOLIFY_DOMAIN is always the dedicated test hostname. */
const deployEnv: NodeJS.ProcessEnv = { ...env, COOLIFY_DOMAIN: env.EPSYLON_INTEGRATION_DOMAIN };
const CHECK_VARIABLE = "EPSYLON_INTEGRATION_CHECK";
const STARTED = ["queued", "in_progress", "finished"];

function filled(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== "";
}

function client(): CoolifyClient {
  return new CoolifyClient({ apiUrl: env.COOLIFY_URL ?? "", token: env.COOLIFY_TOKEN ?? "" });
}

describe.skipIf(!(optedIn && hasApi))("Coolify API integration", () => {
  it("lists projects with the configured token", async () => {
    const projects = await client().listProjects();
    expect(Array.isArray(projects)).toBe(true);
  });
});

describe.skipIf(!(optedIn && hasApi && hasSource))("Coolify deploy lifecycle", () => {
  const created: string[] = [];
  const createdDatabases: string[] = [];
  const createdStorages: string[] = [];

  afterAll(async () => {
    for (const uuid of created) {
      try {
        await client().deleteApplication(uuid);
      } catch (error) {
        // Leave a trace without failing the run twice; the uuid is not a secret.
        console.error(`Could not delete Coolify application ${uuid}: ${String(error)}`);
      }
    }
    for (const uuid of createdDatabases) {
      try {
        await client().deleteDatabase(uuid);
      } catch (error) {
        console.error(`Could not delete Coolify database ${uuid}: ${String(error)}`);
      }
    }
    for (const uuid of createdStorages) {
      const response = await coolifyApi("DELETE", `/s3-storages/${uuid}`);
      if (!response.ok) {
        console.error(`Could not delete Coolify S3 storage ${uuid}: HTTP ${response.status}`);
      }
    }
  });

  it("creates, updates, and deletes an application", { timeout: 180_000 }, async () => {
    // Refuse to create what this run could not delete. Coolify checks the token's `delete`
    // ability before it looks the uuid up: 403 means no permission, 404 means it is there.
    await expectDeletePermission();
    const cwd = projectDirectory();
    const manifest = lifecycleManifest();
    const target = new CoolifyTarget();
    const first = `create-${Date.now()}`;

    const create = await target.deploy({
      cwd,
      manifest,
      env: { ...deployEnv, [CHECK_VARIABLE]: first },
    });
    created.push(create.serviceUuid);
    expect(create.created).toBe(true);
    expect(create.deploymentUuid).toEqual(expect.any(String));
    await expectEnv(create.serviceUuid, first);
    await expectStarted(target, manifest, cwd, create.deploymentUuid);
    expect(create.crons.tasks.map((task) => task.action)).toEqual(["created"]);
    await expectCronTask(create.serviceUuid, "0 5 1 1 *");

    const second = `update-${Date.now()}`;
    coolifyBlock(manifest).applicationUuid = create.serviceUuid;
    manifest.vercel.crons = [{ path: "/epsylon-check", schedule: "0 6 1 1 *" }];
    const update = await target.deploy({
      cwd,
      manifest,
      env: { ...deployEnv, [CHECK_VARIABLE]: second },
    });
    expect(update.created).toBe(false);
    expect(update.serviceUuid).toBe(create.serviceUuid);
    expect(update.deploymentUuid).toEqual(expect.any(String));
    await expectEnv(update.serviceUuid, second);
    await expectStarted(target, manifest, cwd, update.deploymentUuid);
    expect(update.crons.tasks.map((task) => task.action)).toEqual(["updated"]);
    await expectCronTask(update.serviceUuid, "0 6 1 1 *");
    // A second sync with nothing changed must not patch (Coolify's list hides `command`, #119).
    const again = await syncCronTasks(client(), update.serviceUuid, cronTaskSpecs(manifest, "app"));
    expect(again.map((task) => task.action)).toEqual(["unchanged"]);

    const last = await target.lastDeployment({ cwd, manifest, env: deployEnv }, update.serviceUuid);
    expect(last?.deploymentUuid).toEqual(expect.any(String));

    await client().deleteApplication(create.serviceUuid);
    created.length = 0;
    // Coolify deletes in a queued job: poll for up to a minute.
    expect(await gone(create.serviceUuid, 60_000)).toBe(true);
  });

  it("creates and keeps a standalone Postgres (ADR-0011)", { timeout: 180_000 }, async () => {
    await expectDeletePermission();
    const cwd = projectDirectory();
    const manifest = lifecycleManifest();
    manifest.database.postgres.detected = true;
    manifest.database.postgres.hints.envVarNames = ["DATABASE_URL"];
    const target = new CoolifyTarget();
    const env = { ...deployEnv, [CHECK_VARIABLE]: `db-${Date.now()}` };

    const create = await target.deploy({ cwd, manifest, env });
    created.push(create.serviceUuid);
    const databaseUuid = create.database?.uuid;
    expect(create.database?.action).toBe("created");
    if (databaseUuid === undefined) {
      throw new Error("deploy did not create a database");
    }
    createdDatabases.push(databaseUuid);
    const database = await client().findDatabase(databaseUuid);
    expect(database?.isPublic).toBe(false);
    const keys = (await client().listEnvs(create.serviceUuid)).map((entry) => entry.key);
    expect(keys).toContain("DATABASE_URL");

    coolifyBlock(manifest).applicationUuid = create.serviceUuid;
    coolifyBlock(manifest).databaseUuid = databaseUuid;
    const update = await target.deploy({ cwd, manifest, env });
    expect(update.database).toEqual({ uuid: databaseUuid, action: "unchanged" });

    // One backup schedule (#139). The storage is a throwaway with a dummy endpoint, marked usable
    // so Coolify accepts the schedule; the schedule never runs before the cleanup.
    const storage = await createThrowawayStorage();
    createdStorages.push(storage.uuid);
    coolifyBlock(manifest).backup = {
      storage: storage.name,
      schedule: "0 3 1 1 *",
      retentionDays: 7,
    };
    manifest.compliance.backup = { destinationRegion: "FR" };
    const withBackup = await target.deploy({ cwd, manifest, env });
    expect(withBackup.backup).toMatchObject({ action: "created", storage: storage.uuid });
    const [schedule, ...others] = (await client().listDatabaseBackups(databaseUuid)).filter(
      (item) => item.storageUuids.includes(storage.uuid),
    );
    expect(others).toEqual([]);
    expect(schedule).toMatchObject({ frequency: "0 3 1 1 *", saveS3: true, retentionDaysS3: 7 });

    Object.assign(coolifyBlock(manifest).backup ?? {}, { schedule: "0 4 1 1 *" });
    const changed = await target.deploy({ cwd, manifest, env });
    expect(changed.backup).toMatchObject({ action: "updated", uuid: schedule?.uuid });
    const again = await target.deploy({ cwd, manifest, env });
    expect(again.backup).toMatchObject({ action: "unchanged" });
  });

  async function expectDeletePermission(): Promise<void> {
    try {
      await client().deleteApplication("epsylon-permission-probe");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith("Coolify API 404")) {
        return;
      }
      throw new Error(
        `The Coolify token cannot delete applications, so this test would leave one behind. Give the token the read, write, deploy, and delete permissions. (${message})`,
      );
    }
  }

  async function gone(uuid: string, withinMs: number): Promise<boolean> {
    const deadline = Date.now() + withinMs;
    for (;;) {
      if ((await client().findApplication(uuid)) === null) {
        return true;
      }
      if (Date.now() > deadline) {
        return false;
      }
      await new Promise((done) => setTimeout(done, 3_000));
    }
  }

  async function expectCronTask(uuid: string, frequency: string): Promise<void> {
    const tasks = (await client().listScheduledTasks(uuid)).filter((task) =>
      task.name.startsWith("epsylon cron "),
    );
    expect(tasks.map((task) => [task.name, task.frequency, task.container])).toEqual([
      ["epsylon cron /epsylon-check", frequency, "app"],
    ]);
  }

  async function expectEnv(uuid: string, value: string): Promise<void> {
    const envs = await client().listEnvs(uuid);
    const entry = envs.find((item) => item.key === CHECK_VARIABLE);
    expect(entry, `${CHECK_VARIABLE} on application ${uuid}`).toBeDefined();
    if (entry?.value !== null) {
      expect(entry?.value).toBe(value);
    }
  }

  async function expectStarted(
    target: CoolifyTarget,
    manifest: ManifestV1,
    cwd: string,
    deploymentUuid: string | null,
  ): Promise<void> {
    expect(deploymentUuid).not.toBeNull();
    const { status } = await target.deploymentStatus(
      { cwd, manifest, env: deployEnv },
      deploymentUuid ?? "",
    );
    expect(STARTED).toContain(status);
  }
});

/** Raw API call for what Epsylon itself never does, such as creating an S3 storage. */
function coolifyApi(method: string, path: string, body?: unknown): Promise<Response> {
  const root = (env.COOLIFY_URL ?? "").replace(/\/+$/, "");
  return fetch(`${root}/api/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.COOLIFY_TOKEN ?? ""}`,
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function createThrowawayStorage(): Promise<{ uuid: string; name: string }> {
  const name = `epsylon-itest-${Date.now()}`;
  const response = await coolifyApi("POST", "/s3-storages", {
    type: "s3",
    name,
    // Coolify checks that the host resolves; example.com is reserved and never written to here.
    endpoint: "https://example.com",
    bucket: "epsylon-itest",
    region: "eu-west-3",
    key: "itest",
    secret: "itest-not-a-secret",
    is_usable: true,
  });
  const body = (await response.json()) as { uuid?: string };
  if (!response.ok || body.uuid === undefined) {
    throw new Error(`Could not create a throwaway S3 storage: HTTP ${response.status}`);
  }
  return { uuid: body.uuid, name };
}

function lifecycleManifest(): ManifestV1 {
  return manifestV1Schema.parse({
    schemaVersion: 1,
    project: { name: `epsylon-integration-${Date.now()}`, root: "." },
    stack: { framework: "nextjs", nextVersion: null, packageManager: "pnpm" },
    database: { postgres: { detected: false, hints: { envVarNames: [] } } },
    environment: { variables: [{ name: CHECK_VARIABLE, required: true, secret: false }] },
    compliance: { hosting: { region: null } },
    vercel: {
      projectDetected: false,
      // Once a year, so the task never fires during the test (ADR-0009).
      crons: [{ path: "/epsylon-check", schedule: "0 5 1 1 *" }],
      edge: { edgeRoutes: [], middleware: false },
      images: { usesNextImage: false },
      cache: { isrSignals: [], unstableCache: false },
      vendorServices: [],
      routing: { redirects: [], headers: [] },
    },
    target: { coolify: { apiUrl: null, teamSlug: null, applicationUuid: null } },
  });
}

/** `deploy` reads `.epsylon/` locally for the service name; Coolify builds from the git branch. */
function projectDirectory(): string {
  const cwd = mkdtempSync(join(tmpdir(), "epsylon-integration-"));
  const manifest = lifecycleManifest();
  writeManifestFile(join(cwd, "epsylon.yaml"), manifest);
  mkdirSync(join(cwd, ".epsylon"));
  for (const file of generateDockerFiles(manifest)) {
    writeFileSync(join(cwd, file.relativePath), file.contents, "utf8");
  }
  return cwd;
}
