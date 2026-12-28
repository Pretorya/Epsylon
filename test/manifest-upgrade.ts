import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { runDeploy } from "../src/commands/deploy.js";
import { runInit } from "../src/commands/init.js";
import { runPlan } from "../src/commands/plan.js";
import { runStatus } from "../src/commands/status.js";
import { readManifestFile } from "../src/manifest/document.js";
import { type HostId, manifestHost } from "../src/manifest/host.js";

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
] as const;

/** Run both sides of init --update against the same existing application. */
export async function verifyUpgrade(
  sample: (typeof upgrades)[number],
  host: HostId,
  fetch: typeof globalThis.fetch,
  env: NodeJS.ProcessEnv,
) {
  const dir = mkdtempSync(join(tmpdir(), "epsylon-upgrade-"));
  try {
    cpSync(join(import.meta.dirname, sample.source), dir, { recursive: true });
    const cwd = join(dir, sample.root);
    const path = join(cwd, "epsylon.yaml");
    cpSync(join(import.meta.dirname, "fixtures/upgrades", `${sample.version}-${host}.yaml`), path);
    const original = readManifestFile(path);
    const target = manifestHost(original);
    expect(target.id).toBe(host);
    expect(original.project.root).toBe(sample.root);
    expect(original.target[host]).not.toHaveProperty("serverId");
    expect(original.stack.prismaGenerators).toBeUndefined();
    expect(original.database.postgres.major ?? 16).toBe(sample.major);
    const options = { cwd, json: true };
    const deps = { fetch, env: { ...env, OWNER_SETTING: "fixture-only" } };
    let text = "";
    const io = {
      writeOut: (line: string) => {
        text += line;
      },
      writeErr: () => {},
    };
    function success(code: number) {
      expect(code, text).toBe(0);
      const envelope = JSON.parse(text);
      expect(envelope.status).toBe("success");
      expect(text).not.toContain("fixture-only");
      text = "";
      return envelope.data;
    }
    for (const refresh of [false, true]) {
      if (refresh) {
        success(runInit({ ...options, update: true }, io));
        const updated = readManifestFile(path);
        expect(updated.project).toEqual(original.project);
        expect(updated.target).toEqual(original.target);
        expect(updated.compliance).toEqual(original.compliance);
        expect(updated.database).toEqual(original.database);
        expect(updated.environment.variables).toEqual(
          expect.arrayContaining(original.environment.variables),
        );
        expect(updated.stack).toMatchObject(original.stack);
        if (sample.root !== ".")
          expect(updated.stack.prismaGenerators).toEqual(["packages/database"]);
        if (sample.version === "0.5") expect(updated.stack.packageManagerVersion).toBe("9.15.0");
      }
      const before = readFileSync(path, "utf8");
      success(runPlan(options, io));
      const dockerfile = readFileSync(join(cwd, ".epsylon/Dockerfile"), "utf8");
      expect(dockerfile.includes("FROM deps AS migrator")).toBe(sample.worker);
      expect(dockerfile.includes("pnpm --dir ./packages/database exec prisma generate")).toBe(
        refresh && sample.root !== ".",
      );
      const deployed = success(await runDeploy(options, io, deps));
      expect(deployed).toMatchObject({
        host,
        created: false,
        serviceUuid: target.applicationId,
        database: { action: "unchanged", uuid: target.databaseId },
      });
      const status = success(await runStatus(options, io, deps));
      expect(status).toMatchObject({
        host,
        applicationUuid: target.applicationId,
        database: { uuid: target.databaseId, isPublic: false },
      });
      if (host === "dokploy") {
        expect(status.placements).toHaveLength(sample.worker ? 3 : 2);
        for (const item of status.placements) {
          expect(item).toMatchObject({ expectedServerId: null, observedServerId: null });
          expect(item.unverifiable).toBeUndefined();
        }
      }
      expect(readFileSync(path, "utf8")).toBe(before);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
