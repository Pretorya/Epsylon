import { DeployFailedError } from "../targets/errors.js";
import type { DeploymentStatus } from "../targets/target.js";

/** Default for `deploy --timeout`, in seconds. A first Next.js build on a small server can take minutes. */
export const DEFAULT_WAIT_TIMEOUT_SECONDS = 900;

export interface WaitClock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export const realClock: WaitClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
};

export interface WaitResult {
  deploymentStatus: DeploymentStatus;
  probe: { url: string; status: number };
}

const DEPLOYMENT_POLL_MS = 5_000;
const PROBE_POLL_MS = 5_000;
const PROBE_REQUEST_MS = 10_000;

/**
 * Follows one deployment until it ends, then requests the public URL until it answers
 * 2xx or 3xx. Both phases share one deadline. A failed, cancelled, or late deployment and a URL
 * that never answers are `DEPLOY_FAILED` errors that name the deployment.
 */
export async function waitForDeployment(options: {
  /** Name of the host for messages, such as `Coolify`. */
  hostLabel: string;
  deploymentUuid: string;
  url: string;
  timeoutSeconds: number;
  readStatus: (deploymentUuid: string) => Promise<DeploymentStatus>;
  fetch: typeof fetch;
  clock: WaitClock;
}): Promise<WaitResult> {
  const { hostLabel, deploymentUuid, url, clock } = options;
  const deadline = clock.now() + options.timeoutSeconds * 1000;

  let status = await options.readStatus(deploymentUuid);
  while (status === "queued" || status === "in_progress") {
    if (clock.now() >= deadline) {
      throw new DeployFailedError(
        `${hostLabel} deployment ${deploymentUuid} did not finish within ${options.timeoutSeconds} s (still ${status}). It keeps running in ${hostLabel}.`,
      );
    }
    await clock.sleep(DEPLOYMENT_POLL_MS);
    status = await options.readStatus(deploymentUuid);
  }
  if (status === "failed" || status === "cancelled-by-user") {
    throw new DeployFailedError(
      `${hostLabel} deployment ${deploymentUuid} ended as ${status}. Read its logs in ${hostLabel}.`,
    );
  }

  let last = "no answer";
  for (;;) {
    const answer = await probe(options.fetch, url);
    if (typeof answer === "number" && answer >= 200 && answer < 400) {
      return { deploymentStatus: status, probe: { url, status: answer } };
    }
    last = typeof answer === "number" ? `HTTP ${answer}` : answer;
    if (clock.now() >= deadline) {
      throw new DeployFailedError(
        `${hostLabel} deployment ${deploymentUuid} ${status}, but ${url} did not answer within ${options.timeoutSeconds} s (last: ${last}).`,
      );
    }
    await clock.sleep(PROBE_POLL_MS);
  }
}

/** The HTTP status, or why there was none. Redirects are not followed: a 3xx is an answer. */
async function probe(fetchImpl: typeof fetch, url: string): Promise<number | string> {
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(PROBE_REQUEST_MS),
    });
    await response.body?.cancel();
    return response.status;
  } catch (error) {
    if (error instanceof Error) {
      const cause = (error as Error & { cause?: unknown }).cause;
      return cause instanceof Error ? cause.message : error.message;
    }
    return "request failed";
  }
}
