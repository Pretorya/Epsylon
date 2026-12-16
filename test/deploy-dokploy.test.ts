import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { runDeploy } from "../src/commands/deploy.js";
import { runPlan } from "../src/commands/plan.js";
import { runStatus } from "../src/commands/status.js";
import { readManifestFile, writeManifestFile } from "../src/manifest/document.js";
import { type ManifestV1, manifestV1Schema } from "../src/manifest/schema.js";
import { readEnvText } from "../src/targets/dokploy/env-text.js";

const KEY = "dokploy-api-key";
const SECRET = "hunter2";
const HOST = "shop.example.com";
/** YAML would read it as a number without quotes. */
const COMPOSE = "12e5";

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
  cloud = false;
  apiKey = KEY;
  environments = [{ environmentId: "env-1", name: "production", isDefault: true }];
  projects = 1;
  compose: Record<string, unknown> | null = null;
  domains: Record<string, unknown>[] = [];
  otherDomains: Record<string, unknown>[] = [];
  deployments: Deployment[] = [];
  /** Lists of deployments answered before the new one appears. */
  queueReads = 0;
  finalStatus = "done";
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

  private answer({ procedure, body }: Call): Response {
    switch (procedure) {
      case "settings.isCloud":
        return Response.json(this.cloud);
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
          serverId: null,
        };
        return Response.json(this.compose);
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

describe("epsylon deploy on Dokploy (#163)", () => {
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
  });

  it("saves the id of an application created before a failure, without the sent values", async () => {
    dokploy.failures.set("compose.saveEnvironment", {
      status: 400,
      body: {
        message: "Input validation failed",
        data: { zodError: { fieldErrors: { env: [`received ${SECRET}`] } } },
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

  it("says what is not supported yet: Postgres stops, crons warn", async () => {
    const postgres = sampleManifest();
    postgres.database.postgres.detected = true;
    const stopped = await deploy(await project(postgres), {});
    expect(stopped.stderr).toContain("does not create a Postgres on Dokploy yet");
    expect(dokploy.calls).toEqual([]);

    const crons = sampleManifest();
    crons.vercel.crons = [{ path: "/api/cron", schedule: "0 5 * * *" }];
    const warned = await deploy(await project(crons), {});
    expect(warned.code).toBe(0);
    expect(warned.stderr).toContain("vercel.crons are not scheduled");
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

describe("following a Dokploy deployment", () => {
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

  it("explains a missing id, a deleted application and --drift", async () => {
    const cwd = await project();
    expect((await status(cwd, {})).stderr).toContain("target.dokploy.composeId is not set");
    await deploy(cwd, {});
    expect((await status(cwd, { drift: true })).stderr).toContain("does not support Dokploy yet");
    dokploy.compose = null;
    expect((await status(cwd, {})).stderr).toContain(
      `Dokploy application ${COMPOSE} was not found`,
    );
  });
});

async function project(manifest = sampleManifest()): Promise<string> {
  const cwd = mkdtempSync(join(tmpdir(), "epsylon-dokploy-"));
  writeManifestFile(join(cwd, "epsylon.yaml"), manifest);
  expect(await runPlan({ cwd }, capture().io)).toBe(0);
  return cwd;
}

async function deploy(
  cwd: string,
  options: Partial<Parameters<typeof runDeploy>[0]>,
  env: NodeJS.ProcessEnv = {},
) {
  const output = capture();
  let now = 0;
  const code = await runDeploy({ cwd, ...options }, output.io, {
    fetch: dokploy.fetch,
    env: {
      DOKPLOY_URL: "https://dokploy.example.com",
      DOKPLOY_API_KEY: KEY,
      DOKPLOY_DOMAIN: HOST,
      EPSYLON_GIT_REPOSITORY: "https://github.com/example/shop",
      EPSYLON_GIT_BRANCH: "main",
      API_SECRET: SECRET,
      SITE: "hello world",
      ...env,
    },
    clock: {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
  });
  return { code, ...output.read() };
}

async function status(cwd: string, options: Partial<Parameters<typeof runStatus>[0]>) {
  const output = capture();
  const code = await runStatus({ cwd, ...options }, output.io, {
    fetch: dokploy.fetch,
    env: { DOKPLOY_URL: "https://dokploy.example.com", DOKPLOY_API_KEY: KEY },
    probe: {
      resolve: async () => ["203.0.113.7"],
      https: async () => ({
        status: 200,
        certificate: { issuer: "Test", validTo: null, valid: true, error: null },
      }),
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
