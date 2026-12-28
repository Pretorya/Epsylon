import { describe, expect, it } from "vitest";
import { WaitFailure, waitForDeployment } from "../src/commands/deploy-wait.js";
import type { Clock } from "../src/targets/clock.js";
import { DeployFailedError } from "../src/targets/errors.js";
import type { DeploymentStatus } from "../src/targets/target.js";
import { fakeHealth } from "./deploy-health.js";

const URL_UNDER_TEST = "https://app.example.com";

/** A clock that only moves when the code sleeps. */
function fakeClock(): Clock & { slept: number } {
  let now = 0;
  const clock = {
    slept: 0,
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
      clock.slept += ms;
    },
  };
  return clock;
}

function statuses(...sequence: DeploymentStatus[]) {
  const queue = [...sequence];
  return async () => ({
    status: queue.shift() ?? sequence[sequence.length - 1] ?? ("queued" as const),
  });
}

function answers(...sequence: (number | Error)[]): typeof fetch {
  const queue = [...sequence];
  return (async () => {
    const next = queue.length > 1 ? queue.shift() : queue[0];
    if (next instanceof Error) {
      throw next;
    }
    return new Response("", { status: next ?? 200 });
  }) as typeof fetch;
}

async function failure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
  }
  throw new Error("expected a failure");
}

describe("waitForDeployment", () => {
  it("waits for the deployment, then for the URL to answer", async () => {
    const clock = fakeClock();
    const result = await waitForDeployment({
      hostLabel: "Coolify",
      deploymentUuid: "dep1",
      url: URL_UNDER_TEST,
      timeoutSeconds: 600,
      readStatus: statuses("queued", "in_progress", "in_progress", "finished"),
      fetch: answers(new Error("connect ECONNREFUSED"), 502, 200),
      clock,
    });
    expect(result).toEqual({
      deploymentStatus: "finished",
      probe: { url: URL_UNDER_TEST, status: 200 },
    });
    expect(clock.slept).toBe(5 * 5_000);
  });

  it("accepts a redirect as an answer and a skipped deployment as done", async () => {
    const result = await waitForDeployment({
      hostLabel: "Coolify",
      deploymentUuid: "dep1",
      url: URL_UNDER_TEST,
      timeoutSeconds: 60,
      readStatus: statuses("skipped"),
      fetch: answers(308),
      clock: fakeClock(),
    });
    expect(result).toEqual({
      deploymentStatus: "skipped",
      probe: { url: URL_UNDER_TEST, status: 308 },
    });
  });

  it("fails on a failed or cancelled deployment and names it", async () => {
    for (const status of ["failed", "cancelled-by-user"] as const) {
      const error = await failure(
        waitForDeployment({
          hostLabel: "Coolify",
          deploymentUuid: "dep9",
          url: URL_UNDER_TEST,
          timeoutSeconds: 60,
          readStatus: statuses("in_progress", status),
          fetch: answers(200),
          clock: fakeClock(),
        }),
      );
      expect(error).toBeInstanceOf(DeployFailedError);
      expect(error.message).toBe(
        `Coolify deployment dep9 ended as ${status}. Open the application's Deployments tab in Coolify and read the logs for this deployment.`,
      );
    }
  });

  it("stops at the timeout while the deployment still runs", async () => {
    const error = await failure(
      waitForDeployment({
        hostLabel: "Coolify",
        deploymentUuid: "dep2",
        url: URL_UNDER_TEST,
        timeoutSeconds: 12,
        readStatus: statuses("in_progress"),
        fetch: answers(200),
        clock: fakeClock(),
      }),
    );
    expect(error.message).toBe(
      "Coolify deployment dep2 did not finish within 12 s (still in_progress). It keeps running in Coolify.",
    );
  });

  it("stops at the timeout when the URL never answers, with the last reason", async () => {
    const error = await failure(
      waitForDeployment({
        hostLabel: "Coolify",
        deploymentUuid: "dep3",
        url: URL_UNDER_TEST,
        timeoutSeconds: 12,
        readStatus: statuses("finished"),
        fetch: answers(503),
        clock: fakeClock(),
      }),
    );
    expect(error.message).toBe(
      `Coolify deployment dep3 finished, but ${URL_UNDER_TEST} did not answer within 12 s (last: HTTP 503). Check DNS, proxy routing and the application's startup logs in Coolify.`,
    );
  });

  it("reports a network error cause as the last reason", async () => {
    const network = new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND") });
    const error = await failure(
      waitForDeployment({
        hostLabel: "Coolify",
        deploymentUuid: "dep4",
        url: URL_UNDER_TEST,
        timeoutSeconds: 5,
        readStatus: statuses("finished"),
        fetch: answers(network),
        clock: fakeClock(),
      }),
    );
    expect(error.message).toContain("(last: getaddrinfo ENOTFOUND)");
  });
});

describe("opt-in deployment health", () => {
  function setup() {
    const clock = fakeClock();
    const { calls, probe } = fakeHealth(500);
    const options = {
      hostLabel: "Coolify",
      deploymentUuid: "d1",
      url: URL_UNDER_TEST,
      clock,
      timeoutSeconds: 600,
      readStatus: statuses("finished"),
      fetch: answers(200),
      health: {
        settings: { path: "/live", expectedStatuses: [200] },
        probe,
        server: async () => ({ host: "203.0.113.7", source: "server" as const }),
      },
    };
    return { options, calls, clock };
  }
  it.each(["dns", "certificate", "http"] as const)(
    "limits retries and distinguishes %s",
    async (stage) => {
      const { options, clock } = setup();
      if (stage === "dns") options.health.probe.resolve = async () => [];
      if (stage === "certificate")
        options.health.probe.https = async () => ({
          status: 200,
          certificate: { valid: false, error: "SELF_SIGNED", validTo: null, issuer: null },
        });
      let logs = 0;
      const err = await failure(
        waitForDeployment({
          ...options,
          readDiagnostic: async () => {
            logs++;
            throw Error("private-value");
          },
        }),
      );
      expect(err).toBeInstanceOf(WaitFailure);
      expect(err).toMatchObject({
        result: {
          deploymentStatus: "finished",
          health: { attempts: 12, outcome: stage === "http" ? "failed" : `${stage}-pending` },
        },
        diagnostic: { stage },
      });
      expect(logs).toBe(stage === "http" ? 1 : 0);
      expect(JSON.stringify(err)).not.toContain("private-value");
      expect(clock.slept).toBe(55000);
    },
  );

  it("retains a failed deployment even when log access outlasts the deadline", async () => {
    const { options, calls } = setup();
    const error = await failure(
      waitForDeployment({
        ...options,
        deadline: 15,
        readStatus: async () => ({
          status: "failed",
          readDiagnostic: async () => new Promise<never>(() => {}),
        }),
      }),
    );
    expect(error).toMatchObject({
      result: { deploymentStatus: "failed", health: { outcome: "not-run" } },
      diagnostic: { stage: "deployment" },
    });
    expect(calls).toHaveLength(0);
  });

  it("uses the time left after deployment polling and rejects a late success", async () => {
    const { options, clock } = setup();
    const budgets: number[] = [];
    options.health.probe.https = async (_name, ms) => {
      budgets.push(ms);
      await clock.sleep(ms);
      return {
        status: 200,
        certificate: { valid: true, error: null, validTo: null, issuer: null },
      };
    };
    const error = await failure(
      waitForDeployment({
        ...options,
        timeoutSeconds: 6,
        readStatus: statuses("in_progress", "finished"),
      }),
    );
    expect(budgets).toEqual([1000]);
    expect(error).toMatchObject({
      result: { deploymentStatus: "finished", health: { attempts: 1, outcome: "timeout" } },
    });
  });

  it("cannot pass with no URL or no reliable placement information", async () => {
    const { options, calls } = setup();
    for (const url of [null, URL_UNDER_TEST]) {
      const error = await failure(
        waitForDeployment({
          ...options,
          url,
          health: {
            ...options.health,
            server: async () => {
              throw Error("private-value");
            },
          },
        }),
      );
      expect(error).toMatchObject({
        result: { deploymentStatus: "finished", health: { attempts: 0, outcome: "unavailable" } },
        diagnostic: { stage: "placement" },
      });
      expect(error.message).not.toContain("private-value");
    }
    expect(calls).toHaveLength(0);
  });

  it("never verifies an older release after a skipped, unstarted or timed out deployment", async () => {
    const { options, calls } = setup();
    for (const patch of [
      { deploymentUuid: null },
      { readStatus: statuses("skipped") },
      { readStatus: statuses("queued"), timeoutSeconds: 2 },
    ]) {
      const err = await failure(waitForDeployment({ ...options, ...patch }));
      expect(err).toMatchObject({
        result: { health: { outcome: "not-run" } },
        diagnostic: { stage: "deployment" },
      });
    }
    expect(calls).toHaveLength(0);
  });
});
