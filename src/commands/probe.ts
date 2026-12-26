import { promises as dns } from "node:dns";
import { request } from "node:https";
import { isIP } from "node:net";
import type { TLSSocket } from "node:tls";
import type { ServerHost } from "../targets/target.js";

/** What `status --probe` reports for one hostname. It reads DNS and HTTPS and changes nothing. */
export interface ProbeResult {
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
  resolve: (hostname: string) => Promise<string[]>;
  https: (hostname: string, timeoutMs: number) => Promise<HttpsResult>;
}

const TIMEOUT_MS = 10_000;

export const realProbe: ProbeDependencies = { resolve: resolveAddresses, https: probeHttps };

export async function probeHostname(
  hostname: string,
  server: ServerHost,
  deps: ProbeDependencies = realProbe,
): Promise<ProbeResult> {
  const [addresses, serverAddresses, https] = await Promise.all([
    deps.resolve(hostname),
    server.source === "unavailable" ? ([] as string[]) : deps.resolve(server.host),
    deps.https(hostname, TIMEOUT_MS),
  ]);
  const pointsToServer =
    addresses.length > 0 && addresses.every((address) => serverAddresses.includes(address));
  const httpsOk =
    "status" in https && https.status >= 200 && https.status < 400 && https.certificate.valid;
  return {
    hostname,
    addresses,
    server: { ...server, addresses: serverAddresses },
    pointsToServer,
    https,
    ok: pointsToServer && httpsOk,
  };
}

/** Bare hostname from a domain or URL the host reports (`https://app.example.com`). */
export function hostnameOf(value: string): string {
  const trimmed = value.trim();
  try {
    return new URL(/^[a-z]+:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`).hostname;
  } catch {
    return trimmed;
  }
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

export async function resolveAddresses(hostname: string): Promise<string[]> {
  if (isIP(hostname) !== 0) {
    return [hostname];
  }
  const [v4, v6] = await Promise.all([
    dns.resolve4(hostname).catch(() => [] as string[]),
    dns.resolve6(hostname).catch(() => [] as string[]),
  ]);
  return [...v4, ...v6];
}

/** `GET /` over HTTPS without following redirects; the certificate is read even when untrusted. */
export function probeHttps(hostname: string, timeoutMs: number, port = 443): Promise<HttpsResult> {
  return new Promise((resolve) => {
    const req = request(
      {
        host: hostname,
        servername: hostname,
        port,
        path: "/",
        method: "GET",
        rejectUnauthorized: false,
        timeout: timeoutMs,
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
        res.resume();
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`no answer within ${timeoutMs / 1000} s`));
    });
    req.on("error", (error) => {
      resolve({ error: error.message });
    });
    req.end();
  });
}
