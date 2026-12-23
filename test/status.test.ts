import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MANIFEST_MISSING } from "../src/commands/plan.js";
import type { ProbeDependencies } from "../src/commands/probe.js";
import { PROBE_FAILED, runStatus } from "../src/commands/status.js";
import { writeManifestFile } from "../src/manifest/document.js";
import { type ManifestV1, manifestV1Schema } from "../src/manifest/schema.js";
import { DEPLOY_FAILED, DEPLOY_PREREQUISITE } from "../src/targets/errors.js";

const APP = "svg06wty5jjopcsdtjactbcn";
const TOKEN = "status-secret-token";
const ENV = { COOLIFY_TOKEN: TOKEN, COOLIFY_URL: "https://coolify.example.test" };

type Handler = (url: string) => { status?: number; json: unknown };

function fetchWith(handler: Handler): { fetch: typeof fetch; urls: string[]; methods: string[] } {
  const urls: string[] = [];
  const methods: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    urls.push(url);
    methods.push(init?.method ?? "GET");
    const answer = handler(url);
    return new Response(JSON.stringify(answer.json), { status: answer.status ?? 200 });
  }) as typeof fetch;
  return { fetch: fetchImpl, urls, methods };
}

const coolify: Handler = (url) => {
  if (url.endsWith(`/applications/${APP}/scheduled-tasks`)) {
    return { json: [] };
  }
  if (url.endsWith(`/applications/${APP}`)) {
    return { json: { uuid: APP, fqdn: "https://app.example.com", private_key_id: null } };
  }
  if (url.includes(`/deployments/applications/${APP}`)) {
    return {
      json: {
        count: 2,
        deployments: [
          { deployment_uuid: "dep2", status: "finished", created_at: "2026-12-07T14:20:00Z" },
          { deployment_uuid: "dep1", status: "failed", created_at: "2026-12-07T14:00:00Z" },
        ],
      },
    };
  }
  return { status: 404, json: { message: "not found" } };
};

function project(applicationUuid: string | null): string {
  const cwd = mkdtempSync(join(tmpdir(), "epsylon-status-"));
  const manifest: ManifestV1 = manifestV1Schema.parse({
    schemaVersion: 1,
    project: { name: "demo", root: "." },
    stack: { framework: "nextjs", nextVersion: "15.1.0", packageManager: "pnpm" },
    database: { postgres: { detected: false, hints: { envVarNames: [] } } },
    environment: { variables: [] },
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
    target: { coolify: { apiUrl: null, teamSlug: null, applicationUuid } },
  });
  writeManifestFile(join(cwd, "epsylon.yaml"), manifest);
  return cwd;
}

async function status(
  cwd: string,
  fetchImpl: typeof fetch,
  json = false,
  env = ENV,
  probeOptions: { probe?: string | boolean; deps?: ProbeDependencies } = {},
) {
  let stdout = "";
  let stderr = "";
  const code = await runStatus(
    {
      cwd,
      ...(json ? { json: true } : {}),
      ...(probeOptions.probe === undefined ? {} : { probe: probeOptions.probe }),
    },
    { writeOut: (text) => (stdout += text), writeErr: (text) => (stderr += text) },
    {
      fetch: fetchImpl,
      env,
      ...(probeOptions.deps === undefined ? {} : { probe: probeOptions.deps }),
    },
  );
  return { stdout, stderr, code };
}

describe("epsylon status", () => {
  it("prints the application, its domains, and the newest deployment", async () => {
    const { fetch, urls, methods } = fetchWith(coolify);
    const result = await status(project(APP), fetch);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      `Coolify application ${APP}.\nDomains: https://app.example.com\nLast deployment: dep2 (finished, 2026-12-07T14:20:00Z)\n`,
    );
    expect(urls).toContain(
      `https://coolify.example.test/api/v1/deployments/applications/${APP}?take=1`,
    );
    expect(methods.every((method) => method === "GET")).toBe(true);
    expect(result.stdout).not.toContain(TOKEN);
  });

  it("returns the same facts in JSON", async () => {
    const { fetch } = fetchWith(coolify);
    const result = await status(project(APP), fetch, true);
    expect(JSON.parse(result.stdout)).toEqual({
      schemaVersion: 1,
      command: "status",
      status: "success",
      data: {
        host: "coolify",
        applicationUuid: APP,
        domains: ["https://app.example.com"],
        lastDeployment: {
          deploymentUuid: "dep2",
          status: "finished",
          createdAt: "2026-12-07T14:20:00Z",
        },
        crons: [],
        database: null,
        backup: null,
      },
    });
  });

  it("says none when the application has no deployment yet", async () => {
    const { fetch } = fetchWith((url) =>
      url.includes("/deployments/") ? { json: { count: 0, deployments: [] } } : coolify(url),
    );
    const human = await status(project(APP), fetch);
    expect(human.stdout).toContain("Last deployment: none\n");
    const json = await status(project(APP), fetch, true);
    expect(JSON.parse(json.stdout).data.lastDeployment).toBeNull();
  });

  it("asks for a deploy when no application uuid is saved, without calling Coolify", async () => {
    const { fetch, urls } = fetchWith(coolify);
    const result = await status(project(null), fetch, true);
    expect(result.code).toBe(1);
    const error = JSON.parse(result.stdout).errors[0] as { code: string; message: string };
    expect(error.code).toBe(DEPLOY_PREREQUISITE);
    expect(error.message).toContain("Run epsylon deploy first");
    expect(urls).toEqual([]);
  });

  it("reports a missing manifest, a missing token, and an unknown application", async () => {
    const empty = mkdtempSync(join(tmpdir(), "epsylon-status-"));
    const missing = await status(empty, fetchWith(coolify).fetch, true);
    expect(JSON.parse(missing.stdout).errors[0].code).toBe(MANIFEST_MISSING);

    const noToken = await status(project(APP), fetchWith(coolify).fetch, false, {
      COOLIFY_URL: "https://coolify.example.test",
    } as typeof ENV);
    expect(noToken.code).toBe(1);
    expect(noToken.stderr).toContain("COOLIFY_TOKEN");

    const gone = await status(
      project(APP),
      fetchWith(() => ({ status: 404, json: { message: "Application not found." } })).fetch,
      true,
    );
    expect(gone.code).toBe(1);
    expect(JSON.parse(gone.stdout).errors[0].code).toBe(DEPLOY_FAILED);
  });

  it("reports an invalid manifest", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "epsylon-status-"));
    writeFileSync(join(cwd, "epsylon.yaml"), "schemaVersion: 1\n", "utf8");
    const human = await status(cwd, fetchWith(coolify).fetch);
    expect(human.code).toBe(1);
    expect(human.stderr.length).toBeGreaterThan(0);
    const json = await status(cwd, fetchWith(coolify).fetch, true);
    expect(JSON.parse(json.stdout).errors[0].code).toBe("MANIFEST_INVALID");
  });

  it("lists Epsylon's scheduled tasks with their last run, and ignores others", async () => {
    const { fetch } = fetchWith((url) => {
      if (url.endsWith(`/applications/${APP}/scheduled-tasks`)) {
        return {
          json: [
            {
              uuid: "t1",
              name: "epsylon cron /api/cron",
              frequency: "0 5 * * *",
              enabled: false,
              consecutive_failures: 3,
              disabled_reason: "Too many failures",
              application: { uuid: APP, secret_field: "never read" },
            },
            { uuid: "t2", name: "backup", frequency: "0 1 * * *", enabled: true },
          ],
        };
      }
      if (url.endsWith("/scheduled-tasks/t1/executions")) {
        return {
          json: [
            { status: "success", created_at: "2026-12-07T05:00:00Z" },
            { status: "failed", created_at: "2026-12-08T05:00:00Z" },
          ],
        };
      }
      return coolify(url);
    });
    const human = await status(project(APP), fetch);
    expect(human.stdout).toContain(
      "Cron /api/cron (0 5 * * *): disabled (Too many failures), last run failed, 3 failed runs in a row",
    );
    expect(human.stdout).not.toContain("backup");
    expect(human.stdout).not.toContain("never read");

    const json = await status(project(APP), fetch, true);
    expect(JSON.parse(json.stdout).data.crons).toEqual([
      {
        path: "/api/cron",
        schedule: "0 5 * * *",
        taskUuid: "t1",
        enabled: false,
        consecutiveFailures: 3,
        disabledReason: "Too many failures",
        lastRun: "failed",
      },
    ]);
  });

  describe("--probe", () => {
    const READY = {
      status: 200,
      certificate: { issuer: "Let's Encrypt", validTo: null, valid: true, error: null },
    };
    function probeDeps(records: Record<string, string[]>): ProbeDependencies {
      return { resolve: async (host) => records[host] ?? [], https: async () => READY };
    }

    it("probes the application's domain against the Coolify URL host for Coolify's own server", async () => {
      const { fetch } = fetchWith((url) => {
        if (url.endsWith(`/applications/${APP}`)) {
          return {
            json: {
              uuid: APP,
              fqdn: "https://app.example.com",
              destination: { server: { ip: "host.docker.internal" } },
            },
          };
        }
        return coolify(url);
      });
      const deps = probeDeps({
        "app.example.com": ["203.0.113.7"],
        "coolify.example.test": ["203.0.113.7"],
      });
      const human = await status(project(APP), fetch, false, ENV, { probe: true, deps });
      expect(human.code).toBe(0);
      expect(human.stdout).toContain("Probe app.example.com: ready.");
      expect(human.stdout).toContain("Server (Coolify URL host coolify.example.test)");

      const json = await status(project(APP), fetch, true, ENV, { probe: true, deps });
      const envelope = JSON.parse(json.stdout);
      expect(envelope.status).toBe("success");
      expect(envelope.data.probe).toMatchObject({
        hostname: "app.example.com",
        server: { host: "coolify.example.test", source: "coolify-url" },
        pointsToServer: true,
        ok: true,
      });
    });

    it("uses the server address Coolify reports, and exits 1 with PROBE_FAILED when not ready", async () => {
      const { fetch } = fetchWith((url) => {
        if (url.endsWith(`/applications/${APP}`)) {
          return {
            json: {
              uuid: APP,
              fqdn: "https://app.example.com",
              destination: { server: { ip: "203.0.113.7" } },
            },
          };
        }
        return coolify(url);
      });
      const deps = probeDeps({
        "shop.example.com": ["76.76.21.21"],
        "203.0.113.7": ["203.0.113.7"],
      });
      const json = await status(project(APP), fetch, true, ENV, {
        probe: "https://shop.example.com",
        deps,
      });
      expect(json.code).toBe(1);
      const envelope = JSON.parse(json.stdout);
      expect(envelope.status).toBe("error");
      expect(envelope.data.probe.server).toEqual({
        host: "203.0.113.7",
        source: "server",
        addresses: ["203.0.113.7"],
      });
      expect(envelope.errors[0]).toEqual({
        code: PROBE_FAILED,
        message:
          "shop.example.com is not ready: shop.example.com resolves to 76.76.21.21, not only to the server (203.0.113.7).",
      });

      const human = await status(project(APP), fetch, false, ENV, {
        probe: "shop.example.com",
        deps,
      });
      expect(human.code).toBe(1);
      expect(human.stderr).toContain("shop.example.com is not ready");
    });

    it("asks for a hostname when the application has no domain", async () => {
      const { fetch } = fetchWith((url) =>
        url.endsWith(`/applications/${APP}`) ? { json: { uuid: APP, fqdn: null } } : coolify(url),
      );
      const result = await status(project(APP), fetch, true, ENV, {
        probe: true,
        deps: probeDeps({}),
      });
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout).errors[0].message).toContain("--probe <hostname>");
    });
  });
});
