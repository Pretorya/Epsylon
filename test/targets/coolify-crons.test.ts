import { describe, expect, it } from "vitest";
import { manifestV1Schema } from "../../src/manifest/schema.js";
import type {
  CoolifyClient,
  CoolifyScheduledTask,
  CoolifyScheduledTaskBody,
} from "../../src/targets/coolify/client.js";
import { cronTaskSpecs, syncCronTasks, timezoneWarnings } from "../../src/targets/coolify/crons.js";
import { CRON_TASK_PREFIX } from "../../src/targets/crons.js";
import { DeployPrerequisiteError } from "../../src/targets/errors.js";

function manifest(crons: { path: string; schedule: string }[]) {
  return manifestV1Schema.parse({
    schemaVersion: 1,
    project: { name: "demo", root: "." },
    stack: { framework: "nextjs", nextVersion: "15.1.0", packageManager: "pnpm" },
    database: { postgres: { detected: false, hints: { envVarNames: [] } } },
    environment: { variables: [] },
    compliance: { hosting: { region: "FR" } },
    vercel: {
      projectDetected: true,
      crons,
      edge: { edgeRoutes: [], middleware: false },
      images: { usesNextImage: false },
      cache: { isrSignals: [], unstableCache: false },
      vendorServices: [],
      routing: { redirects: [], headers: [] },
    },
    target: { coolify: { apiUrl: null, teamSlug: null, applicationUuid: null } },
  });
}

function specError(path: string, schedule: string): Error {
  try {
    cronTaskSpecs(manifest([{ path, schedule }]), "app");
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
  }
  throw new Error("expected cronTaskSpecs to fail");
}

describe("cronTaskSpecs", () => {
  it("builds one wget task per path in the app container", () => {
    const specs = cronTaskSpecs(
      manifest([
        { path: "/api/cron?job=daily&x=1", schedule: "0  5 * *   *" },
        { path: "/api/cron?job=daily&x=1", schedule: "0 6 * * *" },
      ]),
      "app",
    );
    expect(specs).toEqual([
      {
        path: "/api/cron?job=daily&x=1",
        schedule: "0 5 * * *",
        task: {
          name: "epsylon cron /api/cron?job=daily&x=1",
          command: `wget -q -O /dev/null --header="Authorization: Bearer $CRON_SECRET" 'http://127.0.0.1:3000/api/cron?job=daily&x=1'`,
          frequency: "0 5 * * *",
          container: "app",
          timeout: 300,
        },
      },
    ]);
  });

  it("refuses schedules that are not five fields, unsafe paths and over-long tasks", () => {
    for (const [path, schedule, part] of [
      ["/api/cron", "@daily", "not five cron fields"],
      ["/api/cron", "0 5 * * * *", "not five cron fields"],
      ["api/cron", "0 5 * * *", "must start with /"],
      ["/api/cron'; rm -rf /", "0 5 * * *", "no quote"],
      ["/api/with space", "0 5 * * *", "no quote"],
      [`/${"a".repeat(170)}`, "0 5 * * *", "too long"],
    ] as const) {
      const error = specError(path, schedule);
      expect(error).toBeInstanceOf(DeployPrerequisiteError);
      expect(error.message).toContain(part);
    }
  });
});

function task(path: string, overrides: Partial<CoolifyScheduledTask> = {}): CoolifyScheduledTask {
  const [spec] = cronTaskSpecs(manifest([{ path, schedule: "0 5 * * *" }]), "app");
  if (spec === undefined) {
    throw new Error("no spec");
  }
  return {
    ...spec.task,
    uuid: `uuid-${path}`,
    enabled: true,
    consecutiveFailures: 0,
    disabledReason: null,
    ...overrides,
  };
}

function fakeClient(existing: CoolifyScheduledTask[]) {
  const calls: { op: string; uuid?: string; body?: Partial<CoolifyScheduledTaskBody> }[] = [];
  const client = {
    listScheduledTasks: async () => existing,
    createScheduledTask: async (_app: string, body: CoolifyScheduledTaskBody) => {
      calls.push({ op: "create", body });
      return { uuid: `new-${body.name}` };
    },
    updateScheduledTask: async (
      _app: string,
      uuid: string,
      body: Partial<CoolifyScheduledTaskBody>,
    ) => {
      calls.push({ op: "update", uuid, body });
    },
    deleteScheduledTask: async (_app: string, uuid: string) => {
      calls.push({ op: "delete", uuid });
    },
  } as unknown as CoolifyClient;
  return { client, calls };
}

describe("syncCronTasks", () => {
  it("creates, updates, keeps and deletes only Epsylon's tasks, never touching enabled", async () => {
    const specs = cronTaskSpecs(
      manifest([
        { path: "/new", schedule: "0 1 * * *" },
        { path: "/same", schedule: "0 5 * * *" },
        { path: "/moved", schedule: "30 2 * * *" },
      ]),
      "app",
    );
    const { client, calls } = fakeClient([
      task("/same"),
      task("/moved", { enabled: false, disabledReason: "Too many failures", container: "" }),
      task("/gone"),
      task("/same", { uuid: "duplicate" }),
      { ...task("/hand"), name: "backup database", uuid: "by-hand" },
    ]);
    const changes = await syncCronTasks(client, "app-uuid", specs);
    expect(changes).toEqual([
      { path: "/new", schedule: "0 1 * * *", taskUuid: "new-epsylon cron /new", action: "created" },
      { path: "/same", schedule: "0 5 * * *", taskUuid: "uuid-/same", action: "unchanged" },
      { path: "/moved", schedule: "30 2 * * *", taskUuid: "uuid-/moved", action: "updated" },
      { path: "/gone", schedule: "0 5 * * *", taskUuid: "uuid-/gone", action: "deleted" },
      { path: "/same", schedule: "0 5 * * *", taskUuid: "duplicate", action: "deleted" },
    ]);
    expect(calls).toEqual([
      { op: "create", body: specs[0]?.task },
      { op: "update", uuid: "uuid-/moved", body: { frequency: "30 2 * * *", container: "app" } },
      { op: "delete", uuid: "uuid-/gone" },
      { op: "delete", uuid: "duplicate" },
    ]);
    for (const call of calls) {
      expect(call.body ?? {}).not.toHaveProperty("enabled");
    }
    expect(calls.some((call) => call.uuid === "by-hand")).toBe(false);
  });

  it("keeps a task unchanged when Coolify's list leaves out the command, as 4.7 does", async () => {
    const specs = cronTaskSpecs(manifest([{ path: "/same", schedule: "0 5 * * *" }]), "app");
    const { client, calls } = fakeClient([task("/same", { command: null })]);
    const changes = await syncCronTasks(client, "app-uuid", specs);
    expect(changes.map((change) => change.action)).toEqual(["unchanged"]);
    expect(calls).toEqual([]);
  });

  it("deletes every Epsylon task when vercel.json has no crons left", async () => {
    const { client, calls } = fakeClient([task("/old")]);
    const changes = await syncCronTasks(client, "app-uuid", []);
    expect(changes.map((change) => change.action)).toEqual(["deleted"]);
    expect(calls).toEqual([{ op: "delete", uuid: "uuid-/old" }]);
    expect(CRON_TASK_PREFIX).toBe("epsylon cron ");
  });
});

describe("timezoneWarnings", () => {
  it("warns only when the server is not on UTC", () => {
    expect(timezoneWarnings("UTC")).toEqual([]);
    expect(timezoneWarnings("Etc/UTC")).toEqual([]);
    expect(timezoneWarnings(null)).toEqual([]);
    expect(timezoneWarnings("Europe/Paris")[0]).toContain("Europe/Paris, not UTC");
  });
});
