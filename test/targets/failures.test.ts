import { describe, expect, it } from "vitest";
import { failureHint, networkReason } from "../../src/targets/failures.js";
import { coolifyFailure, dokployFailure, nestedFailure } from "../fixtures/deployment-failures.js";

describe("deployment diagnostics", () => {
  it.each([
    [coolifyFailure.logs, "Install failed"],
    [
      "npm ci can only install packages when package.json and package-lock.json are in sync",
      "Install failed",
    ],
    ["Cannot find module '.prisma/client/default'", "prisma generate"],
    [nestedFailure, "prisma generate"],
    [{ error: { details: "Environment variable not found: DATABASE_URL." } }, "--env-file"],
    ["Missing required environment variable API_TOKEN", "--env-file"],
    ["Error: P3018", "migration history"],
    [dokployFailure, "0.0.0.0:3000"],
  ] as const)(
    "identifies a specific failure without copying the evidence (%#)",
    (evidence, hint) => {
      const advice = failureHint(evidence);
      expect(advice).toContain(hint);
      expect(advice).not.toMatch(/synthetic-|postgres|API_TOKEN|DATABASE_URL|Bearer/i);
    },
  );
  it.each([
    "Running prisma generate, checking lockfile and migrations",
    "Build failed with exit code 1",
    "P3018 and EADDRINUSE",
    "postgresql://db/P1001 Bearer P6001 API_TOKEN=P1001",
    "The deployment must be set up before running the build",
    "",
    null,
  ])("does not guess (%#)", (evidence) => {
    expect(failureHint(evidence)).toBe("");
  });
  it("only keeps known network reasons", () => {
    expect(networkReason(new TypeError("fetch failed", { cause: new Error(dokployFailure) }))).toBe(
      "request failed",
    );
  });
});
