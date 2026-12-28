import type { ProbeDependencies } from "../src/commands/probe.js";

export const healthFlags = {
  wait: true,
  probe: true,
  probePath: "/api/ready",
  expectStatus: "200,204",
  timeout: "7",
};

export const invalidHealthOptions = [
  { probe: true },
  { wait: true, probePath: "/api/ready" },
  { expectStatus: "200" },
  { ...healthFlags, dryRun: true },
  { ...healthFlags, probePath: "//private.example" },
  { ...healthFlags, probePath: "/api?token=private-value" },
  { ...healthFlags, expectStatus: "200,600" },
];

export function fakeHealth(...statuses: number[]) {
  const calls: { hostname: string; timeout: number; path: string }[] = [];
  const probe: ProbeDependencies = {
    resolve: async () => ["203.0.113.7"],
    https: async (hostname, timeout, path) => {
      calls.push({ hostname, timeout, path });
      return {
        status: statuses.length > 1 ? (statuses.shift() ?? 500) : (statuses[0] ?? 500),
        certificate: { valid: true, error: null, issuer: null, validTo: null },
      };
    },
  };
  return { calls, probe };
}

export const diagnosticCases = [
  ["PrismaClientKnownRequestError: P1001", "database", "private hostname"],
  ["Error: APP_SECRET must be set", "environment", "runtime variable"],
  ["listen EADDRINUSE", "startup", "start command"],
  ["PrismaClientInitializationError", "http", "current container"],
  ["P1001 EADDRINUSE", "unknown", "timestamps"],
  ["denied", "http", "proxy routing"],
] as const;

export const sensitiveLog =
  "Authorization: Bearer synthetic-token DATABASE_URL=postgresql://me:hunter2@db/demo API_TOKEN=private-value";
