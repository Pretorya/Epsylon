import { type Clock, within } from "../targets/clock.js";
import { DeployFailedError } from "../targets/errors.js";
import {
  type Diagnostic,
  networkReason,
  type ReadDiagnostic,
  readOptionalDiagnostic,
} from "../targets/failures.js";
import type { DeploymentState, DeploymentStatus } from "../targets/target.js";

import {
  checkHealth,
  type HealthCheck,
  type HealthResult,
  healthDiagnostic,
  httpDiagnostic,
} from "./deploy-health.js";

/** Default for `deploy --timeout`, in seconds. A first Next.js build on a small server can take minutes. */
export const DEFAULT_WAIT_TIMEOUT_SECONDS = 900;

export interface WaitResult {
  deploymentStatus: DeploymentStatus | null;
  probe: { url: string; status: number } | null;
  health?: HealthResult;
}

export class WaitFailure extends DeployFailedError {
  constructor(
    message: string,
    readonly result: WaitResult,
    diagnostic: Diagnostic,
  ) {
    super(message);
    this.diagnostic = diagnostic;
  }
}

const DEPLOYMENT_POLL_MS = 5_000;
const PROBE_POLL_MS = 5_000;
const PROBE_REQUEST_MS = 10_000;

/**
 * Follow one deployment. Use either the legacy URL check or the requested health probe.
 * Keep the last observations on failure so callers can report both outcomes.
 */
export async function waitForDeployment(options: {
  /** Name of the host for messages, such as `Coolify`. */
  hostLabel: string;
  deploymentUuid: string | null;
  url: string | null;
  health?: HealthCheck;
  readDiagnostic?: ReadDiagnostic;
  timeoutSeconds: number;
  deadline?: number;
  readStatus: (deploymentUuid: string) => Promise<DeploymentState>;
  fetch: typeof fetch;
  clock: Clock;
}): Promise<WaitResult> {
  const { hostLabel, deploymentUuid, url, clock } = options;
  const deadline = options.deadline ?? clock.now() + options.timeoutSeconds * 1000;

  const result: WaitResult = {
    deploymentStatus: null,
    probe: null,
    ...(options.health
      ? { health: { outcome: "not-run" as const, attempts: 0, probe: null } }
      : {}),
  };
  const failed = (message: string, diagnostic?: Diagnostic) =>
    new WaitFailure(
      message,
      result,
      diagnostic ?? {
        stage: "deployment",
        evidence: "Deployment success could not be confirmed.",
        nextStep: "Inspect this deployment in the host panel and check its status before retrying.",
      },
    );
  if (deploymentUuid === null) {
    result.deploymentStatus = "queued";
    throw failed(
      `${hostLabel} did not start the deployment within ${options.timeoutSeconds} s. It is still queued.`,
    );
  }
  const remaining = () => deadline - clock.now();
  const late = () =>
    failed(
      `${hostLabel} deployment ${deploymentUuid} did not finish within ${options.timeoutSeconds} s (still ${result.deploymentStatus ?? "unconfirmed"}). It keeps running in ${hostLabel}.`,
    );
  for (;;) {
    let state: DeploymentState;
    try {
      state = options.health
        ? await within(remaining(), () => options.readStatus(deploymentUuid))
        : await options.readStatus(deploymentUuid);
    } catch (error) {
      if (remaining() <= 0) throw late();
      throw failed(
        error instanceof DeployFailedError
          ? error.message
          : `Could not verify ${hostLabel} deployment ${deploymentUuid}. Check deployment read access.`,
      );
    }
    const { status, diagnostic } = state;
    result.deploymentStatus = status;
    if (
      status === "failed" ||
      status === "cancelled-by-user" ||
      (options.health && status === "skipped")
    ) {
      const details = state.readDiagnostic
        ? await readOptionalDiagnostic(state.readDiagnostic, remaining())
        : undefined;
      throw failed(
        `${hostLabel} deployment ${deploymentUuid} ended as ${status}. Open the application's Deployments tab in ${hostLabel} and read the logs for this deployment.`,
        details ?? diagnostic,
      );
    }
    if (status !== "queued" && status !== "in_progress") break;
    if (remaining() <= 0) throw late();
    await clock.sleep(Math.min(DEPLOYMENT_POLL_MS, remaining()));
  }

  if (options.health) {
    const health = await checkHealth(url, options.health, clock, deadline);
    result.health = health;
    const https = health.probe?.https;
    if (https && "status" in https && url)
      result.probe = { url: new URL(options.health.settings.path, url).href, status: https.status };
    if (health.outcome !== "ready") {
      const diagnostic = await healthDiagnostic(health, options.readDiagnostic, remaining());
      throw failed(
        `${hostLabel} deployment ${deploymentUuid} finished. Health check ${health.outcome}.${health.probe?.failureReason ? ` ${health.probe.failureReason}.` : ""}`,
        diagnostic,
      );
    }
    return result;
  }

  if (!url) throw failed(`Missing public URL for ${hostLabel} deployment ${deploymentUuid}.`);
  for (;;) {
    const answer = await probe(options.fetch, url);
    result.probe = typeof answer === "number" ? { url, status: answer } : null;
    if (typeof answer === "number" && answer >= 200 && answer < 400) return result;
    if (remaining() <= 0) {
      const last = typeof answer === "number" ? `HTTP ${answer}` : answer;
      throw new WaitFailure(
        `${hostLabel} deployment ${deploymentUuid} ${result.deploymentStatus}, but ${url} did not answer within ${options.timeoutSeconds} s (last: ${last}). Check DNS, proxy routing and the application's startup logs in ${hostLabel}.`,
        result,
        await httpDiagnostic(result.probe?.status ?? null, options.readDiagnostic),
      );
    }
    await clock.sleep(Math.min(PROBE_POLL_MS, remaining()));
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
    return networkReason(error);
  }
}

export function parseTimeout(value: string | undefined): number | undefined {
  if (value === undefined) {
    return DEFAULT_WAIT_TIMEOUT_SECONDS;
  }
  const seconds = Number(value);
  return Number.isSafeInteger(seconds * 1000) && Number.isInteger(seconds) && seconds > 0
    ? seconds
    : undefined;
}
