import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import assisted from "../docs/spikes/assisted-0.9.1.json" with { type: "json" };
import evidence from "../docs/spikes/automatic-0.9.1.json" with { type: "json" };
import { automatic } from "../scripts/benchmark/automatic.mjs";
import { driver } from "../scripts/benchmark/cli-downloads.mjs";

it.runIf(process.platform === "linux")(
  "captures temporary plans on the isolated builder without extra approvals",
  () => {
    const work = mkdtempSync(join(tmpdir(), "automatic-driver-"));
    try {
      const file = join(work, "temporary Dockerfile");
      const copy = join(work, "copy");
      const tag = "epsylon-abcd:runner";
      writeFileSync(file, "FROM node:24-alpine AS base\n");
      writeFileSync(join(work, "docker"), '#!/bin/bash\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
      vi.stubEnv("PATH", `${work}:/usr/bin:/bin`);
      const PATH = driver(work, "isolated", "http://proxy.invalid", join(work, "log"), true, copy);
      const args = ["--file", file, "--target", "runner", "--tag", tag, "."];
      const output = execFileSync("docker", ["build", ...args], {
        env: { PATH },
        encoding: "utf8",
      });
      expect(output.trim().split("\n")).toEqual([
        "buildx",
        "build",
        "--builder",
        "isolated",
        "--load",
        "--build-context",
        "node:24-alpine=docker-image://mirror.gcr.io/library/node:24-alpine",
        "--build-arg",
        "HTTP_PROXY",
        "--build-arg",
        "HTTPS_PROXY",
        ...args,
      ]);
      expect(readFileSync(copy, "utf8")).toEqual(readFileSync(file, "utf8"));
      expect(readFileSync(join(work, "automatic-tags"), "utf8").trim()).toBe(tag);
    } finally {
      vi.unstubAllEnvs();
      rmSync(work, { recursive: true, force: true });
    }
  },
);

function replay(patch = {}, index = 7) {
  const rows = structuredClone(evidence.rows);
  Object.assign(rows[index], patch);
  return automatic(rows, evidence.cliRevision);
}

it("keeps unchanged configs distinct from refusals and temporary edits", () => {
  const report = replay({ config: { file: "next.config.ts", action: "unchanged" }, edits: [] });
  expect(report.observed).toMatchObject({ images: 1, edited: 2, noOp: 1, refused: 7, failed: 2 });
});

it("recomputes automatic images without credit for assisted, HTTP or PostgreSQL results", () => {
  expect(replay()).toEqual(evidence);
  expect(evidence.observed).toMatchObject({ images: 1, http: "not-run", postgres: "not-run" });
  expect(evidence.rows.filter((r) => r.counted).map((r) => r.repo)).toEqual([
    "mickasmt/next-saas-stripe-starter",
  ]);
  expect(() => automatic(assisted.rows, assisted.cliRevision)).toThrow();
  expect(() => automatic(evidence.rows.slice(1), evidence.cliRevision)).toThrow();
});

it("requires the original digest, temporary edit record, image and cleanup", () => {
  for (const patch of [
    { initial: "a".repeat(64), before: "a".repeat(64), source: "a".repeat(64) },
    { source: "0".repeat(64) },
    { integrity: "changed" },
    { edits: [] },
    { config: null },
    { approvals: ["standalone"] },
    { adjustments: ["manual"] },
    { mode: "configured" },
    { cleanup: "incomplete" },
    { clean: false },
    { removed: false },
    { image: null },
    { skippedMigration: undefined },
    { startup: 200 },
    { postgres: { verified: true } },
  ])
    expect(() => replay(patch)).toThrow();
});

it("checks migration guards and never credits a skipped or missing migration", () => {
  for (const patch of [
    { skippedMigration: true },
    { migration: null },
    { migration: ["next", "build"] },
  ]) {
    const result = replay(patch);
    expect(result.rows[7].counted).toBe(false);
    expect(result.observed.images).toBe(0);
  }
  for (const patch of [{ plan: 0 }, { error: "AUTO_CONFIG_UNSAFE" }, { build: 1 }, { risks: [] }])
    expect(() => replay(patch, 1)).toThrow(/migration|inputs/);
});
