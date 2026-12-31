import { promises as dns } from "node:dns";
import { request } from "node:https";
import { isIP } from "node:net";
import type { TLSSocket } from "node:tls";
import type { ServerHost } from "../targets/target.js";

/** What `status --probe` reports for one hostname. It reads DNS and HTTPS and changes nothing. */
export interface ProbeResult extends ProbeSettings {
  failureReason: string | null;
  hostname: string;
  /** A and AAAA records of the hostname. */
  addresses: string[];
  server: ServerHost & { addresses: string[] };
  /** Every address of the hostname belongs to the server. */
  pointsToServer: boolean;
  https: HttpsResult;
  ok: boolean;
}

export type HttpsResult =
  | {
      status: number;
      certificate: {
        issuer: string | null;
        validTo: string | null;
        /** Trusted by Node's CA store for this hostname. */
        valid: boolean;
        error: string | null;
      };
    }
  | { error: string };

export interface ProbeDependencies {
  resolve: (hostname: string, timeoutMs?: number) => Promise<string[]>;
  https: (hostname: string, timeoutMs: number, path: string) => Promise<HttpsResult>;
}

const TIMEOUT_MS = 10_000;

export interface ProbeSettings {
  path: string;
  expectedStatuses: number[] | "2xx/3xx";
}

export function probeSettings(path = "/", codes?: string): ProbeSettings | string {
  // Keep the request target in origin form. Never echo a rejected value.
  if (
    path.length > 2048 ||
    !/^\/[a-zA-Z0-9._~/-]*$/.test(path) ||
    path.includes("//") ||
    path.split("/").some((part) => part === "." || part === "..")
  )
    return "Use a public --probe-path starting with / and no host, query, fragment, escapes or dot segments.";
  if (codes === undefined) return { path, expectedStatuses: "2xx/3xx" };
  const statuses = codes.split(",");
  if (!statuses.every((value) => /^[2-5]\d{2}$/.test(value)))
    return "Use --expect-status with comma-separated HTTP codes from 200 to 599.";
  return { path, expectedStatuses: [...new Set(statuses.map(Number))] };
}

export function matchesStatus({ expectedStatuses }: ProbeSettings, status: number): boolean {
  return typeof expectedStatuses === "string"
    ? status >= 200 && status < 400
    : expectedStatuses.includes(status);
}

function expectedText(statuses: ProbeSettings["expectedStatuses"]): string {
  return typeof statuses === "string" ? statuses : statuses.join(", ");
}

export const realProbe: ProbeDependencies = {
  resolve: resolveAddresses,
  https: (hostname, timeout, path) => probeHttps(hostname, timeout, 443, path),
};

export async function probeHostname(
  hostname: string,
  server: ServerHost,
  deps: ProbeDependencies = realProbe,
  settings: ProbeSettings = { path: "/", expectedStatuses: "2xx/3xx" },
  budgetMs = TIMEOUT_MS,
): Promise<ProbeResult> {
  const timeoutMs = Math.min(TIMEOUT_MS, budgetMs);
  const [addresses, serverAddresses, https] = await Promise.all([
    deps.resolve(hostname, timeoutMs),
    server.source === "unavailable" ? ([] as string[]) : deps.resolve(server.host, timeoutMs),
    deps.https(hostname, timeoutMs, settings.path),
  ]);
  const pointsToServer =
    addresses.length > 0 && addresses.every((address) => serverAddresses.includes(address));
  const reasons: string[] = [];
  if (server.source === "unavailable") reasons.push(server.note ?? "server address unverifiable");
  else if (!pointsToServer) {
    reasons.push(
      addresses.length === 0
        ? `${hostname} has no A or AAAA record`
        : `${hostname} resolves to ${addresses.join(", ")}, not only to the server (${serverAddresses.join(", ") || server.host})`,
    );
  }
  if ("error" in https) reasons.push(`HTTPS failed: ${https.error}`);
  else {
    if (!matchesStatus(settings, https.status))
      reasons.push(
        `GET ${settings.path} answered HTTP ${https.status}, expected ${expectedText(settings.expectedStatuses)}`,
      );
    if (!https.certificate.valid)
      reasons.push(
        `the certificate is not trusted (${https.certificate.error ?? "unknown reason"})`,
      );
  }
  return {
    ...settings,
    failureReason: reasons.length ? reasons.join("; ") : null,
    hostname,
    addresses,
    server: { ...server, addresses: serverAddresses },
    pointsToServer,
    https,
    ok: reasons.length === 0,
  };
}

/** A host API may return a URL instead of a bare domain. */
function parseDomain(value: string): URL | null {
  const trimmed = value.trim();
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      !url.hostname
    )
      return null;
    return url;
  } catch {
    return null;
  }
}

export function hostnameOf(value: string, hostOnly = false): string | null {
  if (hostOnly && !/^(?:https?:\/\/)?[^/?#@\\\s]+\/?$/i.test(value.trim())) return null;
  return parseDomain(value)?.hostname ?? null;
}

/** Omit credentials, paths and query strings from host-supplied domains. */
export function displayDomain(value: string): string {
  const url = parseDomain(value);
  if (!url) return "[invalid domain]";
  return /^https?:\/\//i.test(value.trim()) ? url.origin : url.host;
}

/** Human lines, one per check. */
export function describeProbe(result: ProbeResult, hostLabel: string): string[] {
  const lines = [
    `Probe ${result.hostname}: ${result.ok ? "ready" : "not ready"}.`,
    `  DNS: ${result.addresses.length === 0 ? "no A or AAAA record" : result.addresses.join(", ")}`,
    ...(result.server.source === "unavailable"
      ? ["  Server address unverifiable."]
      : [
          `  Server (${result.server.source === "server" ? `${hostLabel} server` : `${hostLabel} URL host`} ${result.server.host}): ${result.server.addresses.join(", ") || "not resolved"}`,
          `  Points to the server: ${result.pointsToServer ? "yes" : "no"}`,
        ]),
  ];
  if (result.server.note) lines.push(`  ${result.server.note}`);
  lines.push(`  GET ${result.path} (expected ${expectedText(result.expectedStatuses)})`);
  if ("error" in result.https) {
    lines.push(`  HTTPS: ${result.https.error}`);
  } else {
    const cert = result.https.certificate;
    lines.push(`  HTTPS: HTTP ${result.https.status}`);
    lines.push(
      `  Certificate: ${cert.valid ? "valid" : `not trusted (${cert.error ?? "unknown reason"})`}${cert.issuer === null ? "" : `, issued by ${cert.issuer}`}${cert.validTo === null ? "" : `, expires ${cert.validTo}`}`,
    );
  }
  return lines;
}

export async function resolveAddresses(
  hostname: string,
  timeoutMs = TIMEOUT_MS,
): Promise<string[]> {
  if (isIP(hostname) !== 0) {
    return [hostname];
  }
  const resolver = new dns.Resolver({ timeout: timeoutMs, tries: 1 });
  const [v4, v6] = await Promise.all([
    resolver.resolve4(hostname).catch(() => [] as string[]),
    resolver.resolve6(hostname).catch(() => [] as string[]),
  ]);
  return [...v4, ...v6];
}

/** GET over HTTPS without following redirects; the certificate is read even when untrusted. */
export function probeHttps(
  hostname: string,
  timeoutMs: number,
  port = 443,
  path = "/",
): Promise<HttpsResult> {
  return new Promise((resolve) => {
    const deadline = AbortSignal.timeout(timeoutMs);
    const req = request(
      {
        host: hostname,
        servername: hostname,
        port,
        path,
        method: "GET",
        rejectUnauthorized: false,
        signal: deadline,
        headers: { "user-agent": "epsylon-status-probe" },
      },
      (res) => {
        const socket = res.socket as TLSSocket;
        const cert = socket.getPeerCertificate();
        const issuer = cert?.issuer
          ? [cert.issuer.O, cert.issuer.CN].filter(Boolean).join(" ") || null
          : null;
        const authError = socket.authorizationError;
        resolve({
          status: res.statusCode ?? 0,
          certificate: {
            issuer,
            validTo: cert?.valid_to ? new Date(cert.valid_to).toISOString() : null,
            valid: socket.authorized,
            error: authError === null || authError === undefined ? null : String(authError),
          },
        });
        res.destroy();
      },
    );
    req.on("error", (error: NodeJS.ErrnoException) => {
      // Request errors may include a URL, response bytes or header values.
      if (deadline.aborted) resolve({ error: `no answer within ${timeoutMs / 1000} s` });
      else
        resolve({
          error:
            error.code && /^[A-Z0-9_]+$/.test(error.code) ? error.code : "HTTPS request failed",
        });
    });
    req.end();
  });
}
