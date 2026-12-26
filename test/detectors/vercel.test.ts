import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hasIsr } from "../../src/detectors/isr.js";
import { detectVercel } from "../../src/detectors/vercel.js";
import { manifestV1Schema } from "../../src/manifest/schema.js";

const fixtures = join(import.meta.dirname, "..", "fixtures");
const vercelSchema = manifestV1Schema.pick({ vercel: true });

describe("Next.js ISR (#211)", () => {
  it.each([
    [
      "pages/news.ts",
      "export function getStaticProps() { return found ? {props: {}, revalidate: 60} : {notFound: true} }",
      true,
    ],
    [
      "pages/news.tsx",
      "export const getStaticProps = async () => ({props: {}, revalidate: 30});",
      true,
    ],
    [
      "src/pages/news.tsx",
      "export const getStaticProps = (async () => ({'revalidate': 30})) satisfies GetStaticProps;",
      true,
    ],
    ["app/api/feed/route.ts", "export const revalidate: number = 60;", true],
    ["src/app/layout.js", "export const revalidate = false;", false],
    ["app/page.tsx", "export const revalidate = 0;", false],
    [
      "pages/index.tsx",
      "export function getStaticProps(){return {props: {revalidate: 30}}}",
      false,
    ],
    [
      "pages/team.ts",
      "export function getStaticProps(){function f(){return {revalidate: true}} return {props:{}}}",
      false,
    ],
    ["lib/cache.ts", "const options = { revalidate: 60 };", false],
    ["app/page.js", "// export const revalidate = 60;", false],
    ["app/page.js", "export const revalidate = ", false],
    ["app/page.tsx", "mutate(key, data, {revalidate: true}); export const revalidate = 60;", true],
  ] as const)("inspects %s without evaluating %s", (path, code, expected) => {
    expect(hasIsr(path, code)).toBe(expected);
  });
});

describe("detectVercel", () => {
  it("treats an empty vercel.json as a detected project with no surface", () => {
    const detected = detectVercel(join(fixtures, "next-postgres-vercel-minimal"));
    expect(detected.vercel).toEqual({
      projectDetected: true,
      crons: [],
      edge: { edgeRoutes: [], middleware: false },
      images: { usesNextImage: false },
      cache: { isrSignals: [], unstableCache: false },
      vendorServices: [],
      routing: { redirects: [], headers: [], rewrites: [] },
    });
    expect(vercelSchema.parse(detected)).toEqual(detected);
  });

  it("reads edge, image, cache, and routing from the edge fixture", () => {
    const detected = detectVercel(join(fixtures, "next-edge-middleware"));
    expect(detected.vercel.projectDetected).toBe(true);
    expect(detected.vercel.edge).toEqual({
      edgeRoutes: ["app/og/route.ts"],
      middleware: true,
      middlewareFiles: ["middleware.ts"],
    });
    expect(detected.vercel.images).toEqual({ usesNextImage: true });
    expect(detected.vercel.cache).toEqual({
      isrSignals: ["app/page.tsx", "lib/posts.ts"],
      unstableCache: true,
    });
    expect(detected.vercel.crons).toEqual([]);
    expect(detected.vercel.vendorServices).toEqual([]);
    expect(detected.vercel.routing).toEqual({
      redirects: [{ source: "/old", destination: "/new", permanent: false }],
      headers: [
        {
          source: "/(.*)",
          headers: [{ key: "X-Frame-Options", value: "DENY" }],
        },
      ],
      rewrites: [{ source: "/blog/:slug", destination: "/posts/:slug" }],
    });
  });

  it("marks kv as blocking and analytics as advisory, and keeps the cron", () => {
    const detected = detectVercel(join(fixtures, "next-vercel-kv-blocking"));
    expect(detected.vercel.vendorServices).toEqual([
      { package: "@vercel/analytics", impact: "advisory" },
      { package: "@vercel/kv", impact: "blocking" },
    ]);
    expect(detected.vercel.crons).toEqual([{ path: "/api/cron", schedule: "0 0 * * *" }]);
    expect(detected.vercel.edge).toEqual({ edgeRoutes: [], middleware: false });
    expect(detected.vercel.routing).toEqual({ redirects: [], headers: [], rewrites: [] });
    expect(vercelSchema.parse(detected)).toEqual(detected);
  });

  it("accepts single-quoted edge runtime and src/middleware.ts", () => {
    const cwd = mkdtempSync(join(tmpdir(), "epsylon-vercel-"));
    mkdirSync(join(cwd, "src"));
    mkdirSync(join(cwd, "app"));
    writeFileSync(join(cwd, "src", "middleware.ts"), "export function middleware() {}\n", "utf8");
    writeFileSync(join(cwd, "app", "route.ts"), "export const runtime = 'edge';\n", "utf8");

    const detected = detectVercel(cwd);
    expect(detected.vercel.projectDetected).toBe(true);
    expect(detected.vercel.edge).toEqual({
      edgeRoutes: ["app/route.ts"],
      middleware: true,
      middlewareFiles: ["src/middleware.ts"],
    });
  });

  it.each(["ts", "tsx", "js", "mjs"])(
    "detects both conventions at the root and in src for .%s",
    (extension) => {
      const cwd = mkdtempSync(join(tmpdir(), "epsylon-conventions-"));
      mkdirSync(join(cwd, "src"));
      mkdirSync(join(cwd, "app"));
      writeFileSync(join(cwd, "app", "proxy.ts"), "");
      writeFileSync(join(cwd, "proxy.cjs"), "");
      expect(detectVercel(cwd).vercel.edge.middleware).toBe(false);
      const files = ["middleware", "proxy", "src/middleware", "src/proxy"].map(
        (path) => `${path}.${extension}`,
      );
      for (const file of files) writeFileSync(join(cwd, file), "");
      const result = vercelSchema.parse(detectVercel(cwd));
      expect(result.vercel.edge).toEqual({
        middleware: true,
        middlewareFiles: files,
        edgeRoutes: [],
      });
    },
  );

  it("keeps projectDetected when vercel.json is not valid JSON", () => {
    const cwd = mkdtempSync(join(tmpdir(), "epsylon-vercel-"));
    writeFileSync(join(cwd, "vercel.json"), "{", "utf8");
    expect(detectVercel(cwd).vercel.projectDetected).toBe(true);
    expect(detectVercel(cwd).vercel.crons).toEqual([]);
  });

  it("reports no Vercel project when nothing signals one", () => {
    const cwd = mkdtempSync(join(tmpdir(), "epsylon-vercel-"));
    expect(detectVercel(cwd).vercel.projectDetected).toBe(false);
  });
});
