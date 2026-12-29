import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  describeProbe,
  type HttpsResult,
  hostnameOf,
  type ProbeDependencies,
  probeHostname,
  probeHttps,
  resolveAddresses,
} from "../src/commands/probe.js";

function fakes(records: Record<string, string[]>, https: HttpsResult): ProbeDependencies {
  return { resolve: async (host) => records[host] ?? [], https: async () => https };
}

const TRUSTED: HttpsResult = {
  status: 200,
  certificate: {
    issuer: "Let's Encrypt R11",
    validTo: "2027-03-01T00:00:00.000Z",
    valid: true,
    error: null,
  },
};

describe("probeHostname", () => {
  it("is ready when every address is the server's and HTTPS answers with a trusted certificate", async () => {
    const result = await probeHostname(
      "shop.example.com",
      { host: "coolify.example.com", source: "coolify-url" },
      fakes(
        { "shop.example.com": ["203.0.113.7"], "coolify.example.com": ["203.0.113.7"] },
        TRUSTED,
      ),
    );
    expect(result).toMatchObject({ addresses: ["203.0.113.7"], pointsToServer: true, ok: true });
    expect(describeProbe(result, "Coolify")).toEqual([
      "Probe shop.example.com: ready.",
      "  DNS: 203.0.113.7",
      "  Server (Coolify URL host coolify.example.com): 203.0.113.7",
      "  Points to the server: yes",
      "  GET / (expected 2xx/3xx)",
      "  HTTPS: HTTP 200",
      "  Certificate: valid, issued by Let's Encrypt R11, expires 2027-03-01T00:00:00.000Z",
    ]);
  });

  it("is not ready while one record still points elsewhere, or there is none", async () => {
    const records = {
      "shop.example.com": ["203.0.113.7", "2001:db8::1"],
      "198.51.100.9": ["198.51.100.9"],
      "203.0.113.7": ["203.0.113.7"],
    };
    const split = await probeHostname(
      "shop.example.com",
      { host: "203.0.113.7", source: "server" },
      fakes(records, TRUSTED),
    );
    expect(split.pointsToServer).toBe(false);
    expect(split.ok).toBe(false);

    const none = await probeHostname(
      "new.example.com",
      { host: "203.0.113.7", source: "server" },
      fakes(records, TRUSTED),
    );
    expect(none.pointsToServer).toBe(false);
    expect(describeProbe(none, "Coolify")[1]).toBe("  DNS: no A or AAAA record");
  });

  it("still requires a trusted certificate and correct placement for an explicitly accepted status", async () => {
    const result = await probeHostname(
      "shop.example.com",
      { host: "server", source: "server" },
      fakes(
        { "shop.example.com": ["203.0.113.1"], server: ["203.0.113.2"] },
        {
          status: 307,
          certificate: {
            issuer: null,
            validTo: null,
            valid: false,
            error: "SELF_SIGNED_CERT_IN_CHAIN",
          },
        },
      ),
      { path: "/ready", expectedStatuses: [307] },
    );
    expect(result.ok).toBe(false);
    expect(result.failureReason).toContain("resolves to");
    expect(result.failureReason).toContain("SELF_SIGNED_CERT_IN_CHAIN");
    expect(result.failureReason).not.toContain("answered HTTP");
  });

  it("is not ready on an untrusted certificate, an error status or no HTTPS answer", async () => {
    const records = { "a.example.com": ["203.0.113.7"], server: ["203.0.113.7"] };
    const server = { host: "server", source: "server" } as const;
    const untrusted = await probeHostname(
      "a.example.com",
      server,
      fakes(records, {
        status: 200,
        certificate: {
          issuer: null,
          validTo: null,
          valid: false,
          error: "ERR_TLS_CERT_ALTNAME_INVALID",
        },
      }),
    );
    expect(untrusted.ok).toBe(false);
    expect(describeProbe(untrusted, "Coolify").at(-1)).toBe(
      "  Certificate: not trusted (ERR_TLS_CERT_ALTNAME_INVALID)",
    );

    const broken = await probeHostname(
      "a.example.com",
      server,
      fakes(records, { ...TRUSTED, status: 502 }),
    );
    expect(broken.ok).toBe(false);

    const silent = await probeHostname(
      "a.example.com",
      server,
      fakes(records, { error: "connect ECONNREFUSED" }),
    );
    expect(silent.ok).toBe(false);
    expect(describeProbe(silent, "Coolify").at(-1)).toBe("  HTTPS: connect ECONNREFUSED");
  });
});

describe("hostnameOf", () => {
  it("takes the host of a URL or a bare hostname", () => {
    expect(hostnameOf("https://app.example.com/path")).toBe("app.example.com");
    expect(hostnameOf("app.example.com")).toBe("app.example.com");
    expect(hostnameOf(" APP.example.com:8443 ")).toBe("app.example.com");
  });
});

describe("real DNS and HTTPS", () => {
  it("returns an IP literal as its own address", async () => {
    expect(await resolveAddresses("203.0.113.7")).toEqual(["203.0.113.7"]);
    expect(await resolveAddresses("2001:db8::1")).toEqual(["2001:db8::1"]);
  });

  it.skipIf(!hasOpenssl())(
    "reads the status and an untrusted certificate, and reports errors",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "epsylon-probe-"));
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-days",
          "1",
          "-subj",
          "/O=Epsylon Test/CN=localhost",
          "-keyout",
          join(dir, "key.pem"),
          "-out",
          join(dir, "cert.pem"),
        ],
        { stdio: "ignore" },
      );
      const paths: (string | undefined)[] = [];
      const server = createServer(
        { key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) },
        (req, res) => {
          paths.push(req.url);
          if (req.url === "/silent") return;
          res.writeHead(301, {
            location: "/home?token=private-value",
            "set-cookie": "private-value",
          });
          res.end("private-value");
        },
      );
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      const { port } = server.address() as AddressInfo;
      try {
        const result = await probeHttps("localhost", 5_000, port);
        expect(result).toMatchObject({
          status: 301,
          certificate: { issuer: "Epsylon Test localhost", valid: false },
        });
        if ("certificate" in result) {
          expect(result.certificate.error).toContain("SELF_SIGNED");
          expect(result.certificate.validTo).toMatch(/^\d{4}-\d{2}-\d{2}T/);
        }
        const health = await probeHttps("localhost", 5000, port, "/api/ready");
        expect(health).toMatchObject({ status: 301 });
        expect(JSON.stringify(health)).not.toContain("private-value");
        expect(paths).toEqual(["/", "/api/ready"]);
        await expect(probeHttps("localhost", 100, port, "/silent")).resolves.toEqual({
          error: "no answer within 0.1 s",
        });
      } finally {
        await new Promise((done) => server.close(done));
        rmSync(dir, { recursive: true, force: true });
      }
      const refused = await probeHttps("localhost", 5_000, port);
      expect(refused).toHaveProperty("error");
    },
  );
});

function hasOpenssl(): boolean {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
