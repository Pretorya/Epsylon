import { describe, expect, it } from "vitest";
import { CoolifyClient } from "../../src/targets/coolify/index.js";
import { DeployFailedError, DeployPrerequisiteError } from "../../src/targets/errors.js";

const TOKEN = "1|s3cr3t-coolify-token-value";
const API = "https://coolify.example.test";

type Reply = { status: number; body: string } | Error;

/** A client whose fetch answers each call with the next reply, in order. Reads are tried once. */
function clientWith(...replies: Reply[]): CoolifyClient {
  return retryingClientWith(1, ...replies).client;
}

/** Like `clientWith`, with `attempts` tries per read and no delay. Records each method. */
function retryingClientWith(
  attempts: number,
  ...replies: Reply[]
): { client: CoolifyClient; methods: string[] } {
  const queue = [...replies];
  const methods: string[] = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    methods.push(init?.method ?? "GET");
    const reply = queue.shift();
    if (reply === undefined) {
      throw new Error("unexpected request");
    }
    if (reply instanceof Error) {
      throw reply;
    }
    return new Response(reply.body, { status: reply.status });
  }) as typeof fetch;
  const client = new CoolifyClient({
    apiUrl: API,
    token: TOKEN,
    fetch: fetchImpl,
    readRetry: { attempts, delayMs: 0 },
  });
  return { client, methods };
}

async function failure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
  }
  throw new Error("expected the call to fail");
}

describe("CoolifyClient errors", () => {
  it("refuses a blank token", () => {
    expect(() => new CoolifyClient({ apiUrl: API, token: "  " })).toThrow(DeployPrerequisiteError);
  });

  it("never puts the token in an error message", async () => {
    const echoes: Reply[] = [
      new Error(`connect failed with Authorization: Bearer ${TOKEN}`),
      { status: 401, body: JSON.stringify({ message: `invalid token ${TOKEN}` }) },
      { status: 500, body: `raw failure Bearer ${TOKEN}` },
      // The token straddles the 500-character cut of long error bodies.
      { status: 500, body: `${"x".repeat(490)}${TOKEN} trailing` },
    ];
    for (const reply of echoes) {
      const error = await failure(clientWith(reply).listProjects());
      expect(error).toBeInstanceOf(DeployFailedError);
      expect(error.message).not.toContain(TOKEN);
      expect(error.message).not.toContain(TOKEN.slice(0, 8));
    }
  });

  it("names the API root when Coolify cannot be reached", async () => {
    const error = await failure(clientWith(new Error("ECONNREFUSED")).listProjects());
    expect(error.message).toBe(`Could not reach the Coolify API at ${API}/api/v1: ECONNREFUSED`);
  });

  it("uses the JSON message, the raw body, or a fallback for API errors", async () => {
    const json = await failure(
      clientWith({ status: 422, body: '{"message":"Validation failed."}' }).listServers(),
    );
    expect(json.message).toBe("Coolify API 422: Validation failed.");

    const fields = await failure(
      clientWith({
        status: 422,
        body: JSON.stringify({
          message: "Validation failed.",
          errors: {
            git_repository: ["The git repository must start with https://."],
            name: ["Too long.", "Bad characters."],
          },
        }),
      }).listServers(),
    );
    expect(fields.message).toBe(
      "Coolify API 422: Validation failed. git_repository: The git repository must start with https://.; name: Too long. Bad characters.",
    );

    const raw = await failure(
      clientWith({ status: 502, body: "<html>Bad gateway</html>" }).listServers(),
    );
    expect(raw.message).toBe("Coolify API 502: <html>Bad gateway</html>");

    const empty = await failure(clientWith({ status: 503, body: "  " }).listServers());
    expect(empty.message).toBe("Coolify API 503: request failed");

    const long = await failure(clientWith({ status: 500, body: "y".repeat(800) }).listServers());
    expect(long.message).toBe(`Coolify API 500: ${"y".repeat(500)}…`);
  });

  it("rejects a 2xx response that is not JSON", async () => {
    const error = await failure(clientWith({ status: 200, body: "<html></html>" }).listProjects());
    expect(error.message).toBe("Coolify returned a non-JSON GET /projects response.");
  });

  it("rejects a list that is not an array or has an entry without uuid", async () => {
    const notArray = await failure(clientWith({ status: 200, body: "{}" }).listProjects());
    expect(notArray.message).toBe("Coolify project list was not an array.");

    const noUuid = await failure(clientWith({ status: 200, body: '[{"name":"x"}]' }).listServers());
    expect(noUuid.message).toBe("Coolify server list entry has no uuid.");
  });

  it("falls back to the uuid when a list entry has no name", async () => {
    const projects = await clientWith({ status: 200, body: '[{"uuid":"p1"}]' }).listProjects();
    expect(projects).toEqual([{ uuid: "p1", name: "p1" }]);
  });

  it("rejects a create response without an application uuid", async () => {
    const error = await failure(
      clientWith({ status: 201, body: "" }).createApplication({
        name: "app",
        git_repository: "acme/app",
        git_branch: "main",
        build_pack: "dockercompose",
        base_directory: "/",
        docker_compose_location: "/.epsylon/docker-compose.yml",
      }),
    );
    expect(error.message).toBe("Coolify did not return an application uuid.");
  });

  it("returns null for a 404 application and rethrows other errors", async () => {
    expect(await clientWith({ status: 404, body: "" }).findApplication("abc")).toBeNull();
    const error = await failure(clientWith({ status: 500, body: "boom" }).findApplication("abc"));
    expect(error.message).toBe("Coolify API 500: boom");
  });
});

describe("CoolifyClient envs and delete", () => {
  it("lists env keys and keeps a hidden value as null", async () => {
    const envs = await clientWith({
      status: 200,
      body: JSON.stringify([
        { key: "A", value: "1", is_preview: false },
        { key: "SECRET", value: null },
        { value: "no key" },
        // Coolify's preview copy of a variable whose production entry was deleted (#144).
        { key: "GONE", value: "x", is_preview: true },
      ]),
    }).listEnvs("app1");
    expect(envs).toEqual([
      { key: "A", value: "1" },
      { key: "SECRET", value: null },
    ]);
    const error = await failure(clientWith({ status: 200, body: "{}" }).listEnvs("app1"));
    expect(error.message).toBe("Coolify returned no env list for app1.");
  });

  it("deletes the application with its volumes and configuration", async () => {
    const seen: { url: string; method: string }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), method: init?.method ?? "GET" });
      return new Response(JSON.stringify({ message: "queued" }), { status: 200 });
    }) as typeof fetch;
    await new CoolifyClient({ apiUrl: API, token: TOKEN, fetch: fetchImpl }).deleteApplication(
      "app1",
    );
    expect(seen).toEqual([
      {
        method: "DELETE",
        url: `${API}/api/v1/applications/app1?delete_configurations=true&delete_volumes=true&delete_connected_networks=true&docker_cleanup=true`,
      },
    ]);
  });
});

describe("CoolifyClient application domains", () => {
  async function domainsOf(body: Record<string, unknown>): Promise<readonly string[]> {
    const app = await clientWith({
      status: 200,
      body: JSON.stringify({ uuid: "a1", ...body }),
    }).findApplication("a1");
    return app?.domains ?? [];
  }

  it("reads fqdn as a comma-separated list", async () => {
    expect(await domainsOf({ fqdn: "https://a.test, https://b.test,," })).toEqual([
      "https://a.test",
      "https://b.test",
    ]);
  });

  it("reads docker_compose_domains as JSON text, plain text, or an array", async () => {
    expect(
      await domainsOf({ docker_compose_domains: '[{"name":"app","domain":"https://c.test"}]' }),
    ).toEqual(["https://c.test"]);
    expect(await domainsOf({ docker_compose_domains: "https://d.test" })).toEqual([
      "https://d.test",
    ]);
    expect(await domainsOf({ docker_compose_domains: "not json, https://e.test" })).toEqual([
      "not json",
      "https://e.test",
    ]);
    expect(
      await domainsOf({
        docker_compose_domains: [
          "https://f.test",
          { url: "https://g.test" },
          { fqdn: "https://h.test" },
          7,
        ],
      }),
    ).toEqual(["https://f.test", "https://g.test", "https://h.test"]);
  });

  it("reads the service map Coolify returns once the compose is loaded", async () => {
    expect(
      await domainsOf({
        fqdn: null,
        docker_compose_domains: '{"app":{"domain":"https:\\/\\/app.5-222-75-234.sslip.io"}}',
      }),
    ).toEqual(["https://app.5-222-75-234.sslip.io"]);
    expect(
      await domainsOf({ docker_compose_domains: { app: { domain: "https://a.test" }, db: {} } }),
    ).toEqual(["https://a.test"]);
  });

  it("ignores missing or non-text domain fields", async () => {
    expect(await domainsOf({ fqdn: null, docker_compose_domains: { app: 1 } })).toEqual([]);
  });
});

describe("CoolifyClient clone method", () => {
  async function keyOf(application: Record<string, unknown>): Promise<boolean | undefined> {
    const client = clientWith({
      status: 200,
      body: JSON.stringify({ uuid: "app", ...application }),
    });
    return (await client.findApplication("app"))?.clonesWithDeployKey;
  }

  it("reads a deploy key from the SSH repository Coolify stores (private_key_id is hidden)", async () => {
    expect(await keyOf({ git_repository: "git@github.com:acme/private.git" })).toBe(true);
    expect(await keyOf({ git_repository: "ssh://git@gitlab.example.com/acme/app.git" })).toBe(true);
  });

  it("treats owner/repo, HTTPS or a missing repository as a public clone", async () => {
    expect(await keyOf({ git_repository: "acme/public" })).toBe(false);
    expect(await keyOf({ git_repository: "https://github.com/acme/public.git" })).toBe(false);
    expect(await keyOf({})).toBe(false);
  });

  it("still honours private_key_id when Coolify returns it", async () => {
    expect(await keyOf({ private_key_id: 3, git_repository: "acme/app" })).toBe(true);
  });
});

describe("CoolifyClient read retries", () => {
  it("retries a read after a network error or a 5xx, then succeeds", async () => {
    const { client, methods } = retryingClientWith(
      3,
      new Error("other side closed"),
      { status: 502, body: "Bad gateway" },
      { status: 200, body: '[{"uuid":"p1","name":"Demo"}]' },
    );
    expect(await client.listProjects()).toEqual([{ uuid: "p1", name: "Demo" }]);
    expect(methods).toEqual(["GET", "GET", "GET"]);
  });

  it("gives up after the last attempt and says how many were made", async () => {
    const { client } = retryingClientWith(
      2,
      new Error(`connect failed Bearer ${TOKEN}`),
      new Error(`connect failed Bearer ${TOKEN}`),
    );
    const error = await failure(client.listServers());
    expect(error).toBeInstanceOf(DeployFailedError);
    expect(error.message).toBe(
      `Could not reach the Coolify API at ${API}/api/v1: connect failed Bearer [redacted] (after 2 attempts)`,
    );
  });

  it("does not retry a 4xx read", async () => {
    const { client, methods } = retryingClientWith(3, { status: 401, body: "" });
    await failure(client.listProjects());
    expect(methods).toEqual(["GET"]);
  });

  it("never retries a write, even on a 5xx or a network error", async () => {
    const network = retryingClientWith(3, new Error("socket hang up"));
    const lost = await failure(network.client.startDeployment("app"));
    expect(lost.message).toBe(`Could not reach the Coolify API at ${API}/api/v1: socket hang up`);
    expect(network.methods).toEqual(["POST"]);

    const server = retryingClientWith(3, { status: 500, body: "boom" });
    await failure(server.client.upsertEnvs("app", []));
    expect(server.methods).toEqual(["PATCH"]);
  });
});

describe("CoolifyClient scheduled tasks", () => {
  it("reads only the task fields of a list that embeds the application", async () => {
    const tasks = await clientWith({
      status: 200,
      body: JSON.stringify([
        {
          uuid: "t1",
          name: "epsylon cron /a",
          command: "wget x",
          frequency: "0 5 * * *",
          container: "app",
          timeout: 300,
          enabled: false,
          consecutive_failures: 2,
          disabled_reason: "paused",
          application: { uuid: "app", manual_webhook_secret_github: "s3cret" },
        },
        { name: "no uuid" },
        { uuid: "t2", name: "bare" },
      ]),
    }).listScheduledTasks("app");
    expect(tasks).toEqual([
      {
        uuid: "t1",
        name: "epsylon cron /a",
        command: "wget x",
        frequency: "0 5 * * *",
        container: "app",
        timeout: 300,
        enabled: false,
        consecutiveFailures: 2,
        disabledReason: "paused",
      },
      {
        uuid: "t2",
        name: "bare",
        command: null,
        frequency: "",
        container: "",
        timeout: 0,
        enabled: true,
        consecutiveFailures: 0,
        disabledReason: null,
      },
    ]);
    expect(JSON.stringify(tasks)).not.toContain("s3cret");
  });

  it("rejects a non-list and a create without uuid", async () => {
    expect(
      (await failure(clientWith({ status: 200, body: "{}" }).listScheduledTasks("app"))).message,
    ).toBe("Coolify returned no scheduled task list for app.");
    const body = {
      name: "n",
      command: "c",
      frequency: "0 5 * * *",
      container: "app",
      timeout: 300,
    };
    expect(
      (await failure(clientWith({ status: 201, body: "{}" }).createScheduledTask("app", body)))
        .message,
    ).toBe("Coolify did not return a scheduled task uuid.");
  });

  it("reads the newest run, in either order, and null without runs", async () => {
    const runs = JSON.stringify([
      { status: "success", created_at: "2026-12-07T05:00:00Z" },
      { status: "failed", created_at: "2026-12-08T05:00:00Z" },
    ]);
    expect(await clientWith({ status: 200, body: runs }).lastScheduledTaskRun("app", "t1")).toBe(
      "failed",
    );
    expect(
      await clientWith({ status: 200, body: "[]" }).lastScheduledTaskRun("app", "t1"),
    ).toBeNull();
    expect(
      await clientWith({ status: 200, body: "{}" }).lastScheduledTaskRun("app", "t1"),
    ).toBeNull();
  });

  it("reads the server time zone, or null when Coolify has none", async () => {
    const paris = JSON.stringify({ settings: { server_timezone: "Europe/Paris" } });
    expect(await clientWith({ status: 200, body: paris }).serverTimezone("srv")).toBe(
      "Europe/Paris",
    );
    expect(await clientWith({ status: 200, body: "{}" }).serverTimezone("srv")).toBeNull();
  });
});
