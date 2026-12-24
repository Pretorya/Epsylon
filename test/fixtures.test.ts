import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const fixturesRoot = join(import.meta.dirname, "fixtures");

const scenarios = [
  "next-postgres-vercel-minimal",
  "next-prisma",
  "next-edge-middleware",
  "next-vercel-kv-blocking",
  "next-vercel-blob",
] as const;

function fixturePath(scenario: string, path = ""): string {
  return join(fixturesRoot, scenario, path);
}

function read(scenario: string, path: string): string {
  return readFileSync(fixturePath(scenario, path), "utf8");
}

function readJson(scenario: string, path: string): unknown {
  return JSON.parse(read(scenario, path));
}

function envNames(scenario: string): string[] {
  return read(scenario, ".env.example")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map((line) => line.slice(0, line.indexOf("=")));
}

describe("golden fixtures", () => {
  it("describes every scenario in the README", () => {
    const readme = readFileSync(join(fixturesRoot, "README.md"), "utf8");
    for (const scenario of scenarios) {
      expect(readme).toContain(`## ${scenario}`);
    }
    expect(readme).toContain("epsylon.yaml");
  });

  it.each(scenarios)("%s has no manifest yet and has a Next config", (scenario) => {
    expect(existsSync(fixturePath(scenario, "epsylon.yaml"))).toBe(false);
    expect(existsSync(fixturePath(scenario, "next.config.mjs"))).toBe(true);
  });

  it("minimal is Next, pnpm, and Postgres without Vercel product surface", () => {
    const scenario = "next-postgres-vercel-minimal";
    expect(readJson(scenario, "package.json")).toMatchObject({
      name: scenario,
      packageManager: "pnpm@9.15.0",
      dependencies: {
        next: "15.1.0",
        pg: "8.13.1",
        react: "19.0.0",
        "react-dom": "19.0.0",
      },
    });
    expect(read(scenario, "pnpm-lock.yaml")).toContain('lockfileVersion: "9.0"');
    expect(existsSync(fixturePath(scenario, "package-lock.json"))).toBe(false);
    expect(existsSync(fixturePath(scenario, "yarn.lock"))).toBe(false);
    expect(envNames(scenario)).toEqual(["DATABASE_URL", "POSTGRES_URL", "NEXT_PUBLIC_APP_URL"]);
    expect(read(scenario, "lib/db.ts")).toContain("process.env.DATABASE_URL");
    expect(readJson(scenario, "vercel.json")).toEqual({});
    expect(existsSync(fixturePath(scenario, "middleware.ts"))).toBe(false);
    expect(read(scenario, "package.json")).not.toContain("@vercel/");
  });

  it("edge fixture carries middleware, image, cache, and routing", () => {
    const scenario = "next-edge-middleware";
    expect(readJson(scenario, "package.json")).toMatchObject({
      name: scenario,
      packageManager: "npm@10.9.2",
      dependencies: { next: "15.2.0", react: "19.0.0", "react-dom": "19.0.0" },
    });
    expect(readJson(scenario, "package-lock.json")).toMatchObject({ lockfileVersion: 3 });
    expect(existsSync(fixturePath(scenario, "pnpm-lock.yaml"))).toBe(false);
    expect(existsSync(fixturePath(scenario, ".env.example"))).toBe(false);
    expect(read(scenario, "middleware.ts")).toContain("export function middleware");
    expect(read(scenario, "app/og/route.ts")).toContain('export const runtime = "edge"');
    expect(read(scenario, "app/page.tsx")).toContain('from "next/image"');
    expect(read(scenario, "app/page.tsx")).toContain("export const revalidate = 60");
    expect(read(scenario, "lib/posts.ts")).toContain("unstable_cache");
    expect(readJson(scenario, "vercel.json")).toEqual({
      redirects: [{ source: "/old", destination: "/new", permanent: false }],
      headers: [
        {
          source: "/(.*)",
          headers: [{ key: "X-Frame-Options", value: "DENY" }],
        },
      ],
      rewrites: [{ source: "/blog/:slug", destination: "/posts/:slug" }],
    });
    expect(read(scenario, "package.json")).not.toContain("pg");
    expect(read(scenario, "package.json")).not.toContain("@vercel/");
  });

  it("blob fixture carries @vercel/blob and its token", () => {
    const scenario = "next-vercel-blob";
    expect(readJson(scenario, "package.json")).toMatchObject({
      name: scenario,
      dependencies: { "@vercel/blob": "0.27.0", next: "15.1.0" },
    });
    expect(existsSync(fixturePath(scenario, "package-lock.json"))).toBe(true);
    expect(envNames(scenario)).toEqual(["BLOB_READ_WRITE_TOKEN"]);
    expect(read(scenario, "app/api/upload/route.ts")).toContain('from "@vercel/blob"');
    expect(readJson(scenario, "vercel.json")).toEqual({});
  });

  it("kv fixture carries blocking and advisory vendor packages plus a cron", () => {
    const scenario = "next-vercel-kv-blocking";
    expect(readJson(scenario, "package.json")).toMatchObject({
      name: scenario,
      packageManager: "yarn@1.22.22",
      dependencies: {
        "@vercel/analytics": "1.4.1",
        "@vercel/kv": "3.0.0",
        next: "15.0.0",
        react: "19.0.0",
        "react-dom": "19.0.0",
      },
    });
    expect(read(scenario, "yarn.lock")).toContain("yarn lockfile v1");
    expect(read(scenario, "yarn.lock")).toContain("next@15.0.0");
    expect(existsSync(fixturePath(scenario, "pnpm-lock.yaml"))).toBe(false);
    expect(existsSync(fixturePath(scenario, "package-lock.json"))).toBe(false);
    expect(envNames(scenario)).toEqual([
      "KV_URL",
      "KV_REST_API_URL",
      "KV_REST_API_TOKEN",
      "KV_REST_API_READ_ONLY_TOKEN",
    ]);
    expect(read(scenario, "app/layout.tsx")).toContain("@vercel/analytics/react");
    expect(read(scenario, "app/api/cron/route.ts")).toContain("process.env.KV_REST_API_TOKEN");
    expect(readJson(scenario, "vercel.json")).toEqual({
      crons: [{ path: "/api/cron", schedule: "0 0 * * *" }],
    });
    expect(existsSync(fixturePath(scenario, "middleware.ts"))).toBe(false);
    expect(read(scenario, "package.json")).not.toContain('"pg"');
  });
});
