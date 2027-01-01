import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { expect } from "vitest";
import { runDeploy } from "../src/commands/deploy.js";
import { runDoctor } from "../src/commands/doctor.js";
import { runFix } from "../src/commands/fix.js";
import { runInit } from "../src/commands/init.js";
import { runPlan } from "../src/commands/plan.js";
import { runStatus } from "../src/commands/status.js";
import { readManifestFile } from "../src/manifest/document.js";
import { type HostId, manifestHost } from "../src/manifest/host.js";

export const workspaceUpgrade = {
  version: "0.7-workspace",
  source: "e2e/pnpm-turbo",
  root: "apps/web",
  major: 18,
  worker: true,
} as const;

export const workspace08 = {
  ...workspaceUpgrade,
  version: "0.8-workspace",
} as const;
export const savedCron = {
  name: "epsylon cron /api/tick",
  command: `wget -q -O /dev/null --header="Authorization: Bearer $CRON_SECRET" 'http://127.0.0.1:3000/api/tick'`,
  enabled: false,
};

export const upgrades = [
  {
    version: "0.5",
    source: "fixtures/next-postgres-vercel-minimal",
    root: ".",
    major: 16,
    worker: false,
  },
  { version: "0.6", source: "fixtures/next-prisma", root: ".", major: 17, worker: true },
  {
    version: "0.6-workspace",
    source: "e2e/pnpm-turbo",
    root: "apps/web",
    major: 18,
    worker: false,
  },
  workspaceUpgrade,
  workspace08,
] as const;

/** Snapshot all sources and generated files, including untracked additions during read-only steps. */
function snapshot(dir: string, app?: string) {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((file) => {
      if (!app) return true;
      const path = relative(app, join(dir, file));
      return path !== "epsylon.yaml" && path !== ".epsylon" && !path.startsWith(`.epsylon${sep}`);
    })
    .sort()
    .map((file) => {
      const path = join(dir, file);
      return [file, statSync(path).isFile() ? readFileSync(path, "utf8") : null];
    });
}

/** Run both sides of init --update against the same existing application. */
export async function verifyUpgrade(
  sample: Omit<(typeof upgrades)[number], "worker"> & { worker: boolean },
  host: HostId,
  fetch: typeof globalThis.fetch,
  env: NodeJS.ProcessEnv,
  remote = false,
) {
  const dir = mkdtempSync(join(tmpdir(), "epsylon-upgrade-"));
  try {
    cpSync(join(import.meta.dirname, sample.source), dir, { recursive: true });
    const cwd = join(dir, sample.root);
    const path = join(cwd, "epsylon.yaml");
    const current = sample.version === "0.8-workspace";
    const version = remote ? sample.version.replace("workspace", "remote") : sample.version;
    const fixture = join(import.meta.dirname, "fixtures/upgrades", `${version}-${host}.yaml`);
    cpSync(fixture, path);
    const original = readManifestFile(path);
    const target = manifestHost(original);
    expect(target.id).toBe(host);
    expect(original.project.root).toBe(sample.root);
    const serverId = remote ? "srv_1" : null;
    if (remote || (host === "dokploy" && current))
      expect(original.target.dokploy).toHaveProperty("serverId", serverId);
    else expect(original.target[host]).not.toHaveProperty("serverId");
    if (current && !sample.worker) {
      expect(original.database.migrations).toBeNull();
      expect(original.target.dokploy?.migrationId).toBeNull();
    }
    const configuredWorkspace = current || sample.version === "0.7-workspace";
    expect(original.stack.prismaGenerators).toEqual(
      configuredWorkspace ? ["packages/database"] : undefined,
    );
    expect(original.database.postgres.major ?? 16).toBe(sample.major);
    const options = { cwd, json: true };
    const methods: string[] = [];
    const probes: string[] = [];
    const deps = {
      fetch: ((input, init) => {
        methods.push(init?.method ?? "GET");
        return fetch(input, init);
      }) as typeof globalThis.fetch,
      env: {
        ...env,
        OWNER_SETTING: "fixture-only",
        NEXT_PUBLIC_SITE: "fixture-only-site",
        ...(current && host === "dokploy" ? { DOKPLOY_SERVER_ID: "unrelated" } : {}),
      },
      probe: {
        resolve: async () => ["198.51.100.15"],
        https: async (_host: string, _timeout: number, path: string) => {
          probes.push(path);
          return {
            status: 204,
            certificate: { valid: true, issuer: null, validTo: null, error: null },
          };
        },
      },
    };
    let text = "";
    const io = {
      writeOut: (line: string) => {
        text += line;
      },
      writeErr: (line: string) => {
        throw new Error(`Unexpected stderr during a JSON command (${line.length} characters)`);
      },
    };
    function envelope(command: string, code: number, expected = 0) {
      expect(code, text).toBe(expected);
      expect(text.trim().split("\n")).toHaveLength(1);
      const result = JSON.parse(text);
      expect(result).toMatchObject({
        command,
        schemaVersion: 1,
        status: expected ? "error" : "success",
      });
      expect(text).not.toContain("fixture-only");
      text = "";
      return expected ? result.errors : result.data;
    }
    const config = join(cwd, "next.config.mjs");
    const configBefore = readFileSync(config, "utf8");
    const sources = snapshot(dir, cwd);
    const untouched = snapshot(dir);
    const doctor = envelope("doctor", runDoctor(options, io));
    expect(doctor).toMatchObject({
      root: sample.root,
      checks: expect.any(Array),
      nextConfig: { file: "next.config.mjs" },
    });
    // Keep reading the original fields independently of the new readiness report.
    expect(doctor.checks).toContainEqual(
      expect.objectContaining({
        id: "lockfile",
        operation: "image install",
        status: expect.any(String),
        message: expect.any(String),
      }),
    );
    expect(doctor.toolchain.manager).toBe(original.stack.packageManager);
    const fix = envelope("fix", runFix(options, io));
    expect(fix.action).toBe(sample.version === "0.5" ? "preview" : "unchanged");
    if (fix.action === "preview") expect(fix.previewId).toEqual(expect.any(String));
    expect(envelope("fix", runFix({ ...options, migrations: true }, io)).action).toBe("unchanged");
    if (sample.version === "0.5") {
      expect(doctor.nextConfig.findings).toContainEqual(
        expect.objectContaining({ state: "missing" }),
      );
      expect(envelope("init", runInit({ ...options, fixNext: true }, io)).action).toBe("preview");
    }
    expect(snapshot(dir)).toEqual(untouched);
    const preview = envelope("init", runInit({ ...options, update: true, dryRun: true }, io));
    expect(preview).toMatchObject({
      dryRun: true,
      updated: false,
      manifestPath: expect.any(String),
      changes: expect.any(Array),
      kept: expect.any(Array),
    });
    expect(snapshot(dir)).toEqual(untouched);
    const changedPaths = {
      "0.5": ["/stack/packageManagerVersion"],
      "0.6": [],
      "0.6-workspace": ["/stack/prismaGenerators"],
      "0.7-workspace": [],
      "0.8-workspace": [],
    };
    expect(preview.changes.map(({ path }: { path: string }) => path)).toEqual(
      changedPaths[sample.version],
    );
    for (const refresh of [false, true]) {
      if (refresh) {
        const applied = envelope("init", runInit({ ...options, update: true }, io));
        expect(applied).toMatchObject({
          dryRun: false,
          updated: preview.changes.length > 0,
          changes: preview.changes,
          kept: preview.kept,
        });
        if (!preview.changes.length)
          expect(readFileSync(path, "utf8")).toBe(readFileSync(fixture, "utf8"));
        const once = snapshot(dir);
        expect(envelope("init", runInit({ ...options, update: true }, io))).toMatchObject({
          updated: false,
          changes: [],
        });
        expect(snapshot(dir)).toEqual(once);
        const updated = readManifestFile(path);
        expect(updated.project).toEqual(original.project);
        expect(updated.target).toEqual(original.target);
        expect(updated.compliance).toEqual(original.compliance);
        expect(updated.database).toEqual(original.database);
        expect(updated.vercel.crons).toEqual(original.vercel.crons);
        expect(updated.environment.variables).toEqual(original.environment.variables);
        expect(snapshot(dir, cwd)).toEqual(sources);
        expect(updated.stack).toMatchObject(original.stack);
        if (sample.root !== ".")
          expect(updated.stack.prismaGenerators).toEqual(["packages/database"]);
        if (sample.version === "0.5") expect(updated.stack.packageManagerVersion).toBe("9.15.0");
      }
      const before = readFileSync(path, "utf8");
      const plan = envelope("plan", runPlan(options, io));
      expect(plan.outputs).toContainEqual(expect.stringContaining(".epsylon/Dockerfile"));
      const generated = snapshot(dir);
      expect(snapshot(dir, cwd)).toEqual(sources);
      expect(readFileSync(path, "utf8")).toBe(before);
      expect(envelope("plan", runPlan(options, io))).toEqual(plan);
      expect(snapshot(dir)).toEqual(generated);
      const dockerfile = readFileSync(join(cwd, ".epsylon/Dockerfile"), "utf8");
      expect(dockerfile.includes("FROM deps AS migrator")).toBe(sample.worker);
      expect(dockerfile.includes("pnpm --dir ./packages/database exec prisma generate")).toBe(
        (refresh || configuredWorkspace) && sample.root !== ".",
      );
      if (configuredWorkspace && sample.worker)
        expect(dockerfile).toContain(`CMD ${JSON.stringify(original.database.migrations)}`);
      expect(dockerfile.includes("--mount=type=secret,id=OWNER_SETTING,")).toBe(
        current || sample.worker,
      );
      if (current) {
        expect(dockerfile).toContain("ARG NEXT_PUBLIC_SITE");
        expect(dockerfile).not.toContain("ARG OWNER_SETTING");
        expect(dockerfile).not.toContain("OPTIONAL_INPUT");
      }
      methods.length = 0;
      const dry = envelope("deploy", await runDeploy({ ...options, dryRun: true }, io, deps));
      expect(dry).toMatchObject({
        host,
        dryRun: true,
        changes: expect.any(Array),
        warnings: expect.any(Array),
      });
      if (host === "dokploy") expect(dry.serverId).toBe(serverId);
      expect(dry.changes).toContainEqual(
        expect.objectContaining({ resource: "database", action: "unchanged" }),
      );
      for (const action of ["create", "delete"])
        expect(dry.changes).not.toContainEqual(expect.objectContaining({ action }));
      if (current)
        for (const resource of ["backup", "cron"])
          expect(dry.changes).toContainEqual(
            expect.objectContaining({ resource, action: "unchanged" }),
          );
      expect(methods.length).toBeGreaterThan(0);
      expect(new Set(methods)).toEqual(new Set(["GET"]));
      expect(snapshot(dir)).toEqual(generated);
      const deployed = envelope("deploy", await runDeploy(options, io, deps));
      expect(deployed).toMatchObject({
        host,
        created: false,
        serviceUuid: target.applicationId,
        database: { action: "unchanged", uuid: target.databaseId },
      });
      if (current) {
        expect(deployed.backup).toMatchObject({
          action: "unchanged",
          uuid: "backup-1",
          deleted: [],
        });
        expect(deployed.crons.tasks).toMatchObject([
          { action: "unchanged", taskUuid: "task-1", path: "/api/tick" },
        ]);
      }
      expect(deployed).toHaveProperty("deploymentUuid");
      expect(deployed).not.toHaveProperty("health");
      methods.length = 0;
      const status = envelope("status", await runStatus(options, io, deps));
      expect(status).not.toHaveProperty("probe");
      expect(status).toHaveProperty("lastDeployment");
      expect(probes).toEqual([]);
      expect(status).toMatchObject({
        host,
        applicationUuid: target.applicationId,
        database: { uuid: target.databaseId, isPublic: false },
      });
      if (current) {
        expect(status.backup).toMatchObject({
          uuid: "backup-1",
          enabled: false,
          schedule: "0 3 * * *",
        });
        expect(status.crons).toMatchObject([
          { enabled: false, path: "/api/tick", schedule: "0 5 * * *" },
        ]);
      }
      if (host === "dokploy") {
        expect(status.placements).toHaveLength(sample.worker ? 3 : 2);
        for (const item of status.placements) {
          expect(item).toMatchObject({ expectedServerId: serverId, observedServerId: serverId });
          expect(item.unverifiable).toBeUndefined();
        }
      }
      if (refresh) {
        const custom = envelope(
          "status",
          await runStatus(
            { ...options, probe: true, probePath: "/api/health", expectStatus: "204" },
            io,
            deps,
          ),
        );
        expect(custom.probe).toMatchObject({
          ok: true,
          path: "/api/health",
          expectedStatuses: [204],
          https: { status: 204 },
        });
        expect(probes).toEqual(["/api/health"]);
      }
      expect(new Set(methods)).toEqual(new Set(["GET"]));
      expect(snapshot(dir)).toEqual(generated);
      expect(readFileSync(config, "utf8")).toBe(configBefore);
      expect(readFileSync(path, "utf8")).toBe(before);
    }
    // A future manifest must never be silently rewritten or sent to a provider.
    writeFileSync(path, readFileSync(path, "utf8").replace("schemaVersion: 1", "schemaVersion: 2"));
    const incompatible = snapshot(dir);
    methods.length = 0;
    expect(envelope("doctor", runDoctor(options, io), 1)).toContainEqual(
      expect.objectContaining({ code: "DOCTOR_MANIFEST" }),
    );
    expect(envelope("init", runInit({ ...options, update: true }, io), 1)).toContainEqual(
      expect.objectContaining({ code: "MANIFEST_INVALID" }),
    );
    expect(
      envelope("deploy", await runDeploy({ ...options, dryRun: true }, io, deps), 1),
    ).toContainEqual(expect.objectContaining({ code: "MANIFEST_INVALID" }));
    expect(methods).toEqual([]);
    expect(snapshot(dir)).toEqual(incompatible);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
