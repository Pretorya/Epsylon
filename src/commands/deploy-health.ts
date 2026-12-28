import { type Clock, within } from "../targets/clock.js";
import {
  type Diagnostic,
  type ReadDiagnostic,
  readOptionalDiagnostic,
} from "../targets/failures.js";
import type { ServerHost } from "../targets/target.js";
import {
  hostnameOf,
  type ProbeDependencies,
  type ProbeResult,
  type ProbeSettings,
  probeHostname,
} from "./probe.js";

export interface HealthCheck {
  settings: ProbeSettings;
  server: () => Promise<ServerHost>;
  probe?: ProbeDependencies | undefined;
}

export interface HealthResult {
  outcome:
    | "not-run"
    | "ready"
    | "dns-pending"
    | "certificate-pending"
    | "unavailable"
    | "timeout"
    | "failed";
  attempts: number;
  probe: ProbeResult | null;
}

const MAX_ATTEMPTS = 12;
const POLL_MS = 5000;

export function probeOutcome(probe: ProbeResult): HealthResult["outcome"] {
  if (probe.server.source === "unavailable") return "unavailable";
  if (!probe.pointsToServer) return "dns-pending";
  if ("status" in probe.https && !probe.https.certificate.valid) return "certificate-pending";
  if ("error" in probe.https && probe.https.error.startsWith("no answer within")) return "timeout";
  return probe.ok ? "ready" : "failed";
}

export async function checkHealth(
  url: string | null,
  check: HealthCheck,
  clock: Clock,
  deadline: number,
): Promise<HealthResult> {
  const result: HealthResult = { outcome: "unavailable", attempts: 0, probe: null };
  const hostname = url && hostnameOf(url, true);
  if (!hostname) return result;
  const remaining = () => deadline - clock.now();
  try {
    const server = await within(remaining(), check.server);
    if (remaining() <= 0) return { ...result, outcome: "timeout" };
    if (server.source === "unavailable") return result;
    while (result.attempts < MAX_ATTEMPTS && remaining() > 0) {
      result.attempts++;
      const budget = remaining();
      const probe = await within(budget, () =>
        probeHostname(hostname, server, check.probe, check.settings, budget),
      );
      if (remaining() <= 0) return { ...result, outcome: "timeout" };
      result.probe = probe;
      if (probe.ok) return { ...result, outcome: "ready" };
      result.outcome = probeOutcome(probe);
      if (result.attempts >= MAX_ATTEMPTS || remaining() <= POLL_MS) break;
      await clock.sleep(POLL_MS);
    }
    return remaining() <= 0 ? { ...result, outcome: "timeout" } : result;
  } catch {
    return { ...result, outcome: remaining() <= 0 ? "timeout" : "unavailable" };
  }
}

/** Only errors from a reachable, trusted application warrant looking at its logs. */
export async function httpDiagnostic(
  status: number | null,
  read?: ReadDiagnostic,
  timeoutMs = 5000,
): Promise<Diagnostic> {
  const evidence =
    status === null ? "No HTTP response was received." : `The endpoint returned HTTP ${status}.`;
  const fallback: Diagnostic = {
    stage: "http",
    evidence,
    nextStep: "Check the route and expected status, proxy routing and the running container logs.",
  };
  if (!read || status === null || status < 500) return fallback;
  const match = await readOptionalDiagnostic(read, timeoutMs);
  return match
    ? { ...match, evidence: `${evidence} ${match.evidence}` }
    : { ...fallback, logs: "unavailable" };
}

export async function healthDiagnostic(
  health: HealthResult,
  read?: ReadDiagnostic,
  timeoutMs?: number,
): Promise<Diagnostic> {
  switch (health.outcome) {
    case "dns-pending":
      return {
        stage: "dns",
        evidence: "DNS does not match the live server.",
        nextStep:
          "Check A and AAAA records and any CDN or proxy. Retry status --probe after propagation.",
      };
    case "certificate-pending":
      return {
        stage: "certificate",
        evidence: "The public certificate is not trusted.",
        nextStep:
          "Check certificate issuance, the hostname and the proxy TLS configuration. Retry status --probe.",
      };
    case "unavailable":
      return {
        stage: "placement",
        evidence: "The public endpoint or server address could not be verified.",
        nextStep: "Check the deployed domain, server placement and host API read permissions.",
      };
    case "timeout":
      return {
        stage: "http",
        evidence: "The health check timed out.",
        nextStep:
          "Retry status --probe with the same path and expected codes. Check response times and the wait budget.",
      };
    default: {
      const https = health.probe?.https;
      return httpDiagnostic(https && "status" in https ? https.status : null, read, timeoutMs);
    }
  }
}
