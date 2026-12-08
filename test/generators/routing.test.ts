import { describe, expect, it } from "vitest";
import { convertRouting, generateRoutingFile } from "../../src/generators/routing.js";
import { type ManifestV1, manifestV1Schema } from "../../src/manifest/schema.js";

type Routing = ManifestV1["vercel"]["routing"];

function routing(partial: Partial<Routing>): Routing {
  return { redirects: [], headers: [], rewrites: [], ...partial };
}

describe("convertRouting", () => {
  it("maps redirects: permanent by default, statusCode kept, conditions copied", () => {
    const converted = convertRouting(
      routing({
        redirects: [
          { source: "/a", destination: "/b" },
          { source: "/c", destination: "/d", permanent: false },
          { source: "/e", destination: "https://example.com/e", statusCode: 302, permanent: true },
          {
            source: "/f",
            destination: "/g",
            has: [
              { type: "header", key: "x-flag", value: "1" },
              { type: "host", value: "old.example.com" },
            ],
            missing: [{ type: "cookie", key: "seen" }],
          },
        ],
      }),
    );
    expect(converted.redirects).toEqual([
      { source: "/a", destination: "/b", permanent: true },
      { source: "/c", destination: "/d", permanent: false },
      { source: "/e", destination: "https://example.com/e", statusCode: 302 },
      {
        source: "/f",
        destination: "/g",
        permanent: true,
        has: [
          { type: "header", key: "x-flag", value: "1" },
          { type: "host", value: "old.example.com" },
        ],
        missing: [{ type: "cookie", key: "seen" }],
      },
    ]);
    expect(converted.notes).toEqual([]);
  });

  it("maps headers and rewrites", () => {
    const converted = convertRouting(
      routing({
        headers: [{ source: "/(.*)", headers: [{ key: "X-Frame-Options", value: "DENY" }] }],
        rewrites: [
          { source: "/blog/:slug", destination: "/posts/:slug" },
          { source: "/api/:path*", destination: "https://api.example.com/:path*" },
        ],
      }),
    );
    expect(converted.headers).toEqual([
      { source: "/(.*)", headers: [{ key: "X-Frame-Options", value: "DENY" }] },
    ]);
    expect(converted.rewrites).toHaveLength(2);
  });

  it("leaves out entries Next.js cannot take, and says why", () => {
    const converted = convertRouting(
      routing({
        redirects: [
          { source: "old", destination: "/b" },
          { source: "/x" },
          { source: "/y", destination: "/z", statusCode: 418 },
          { source: "/p", destination: "/q", permanent: "yes" },
          { source: "/h", destination: "/i", has: [{ type: "path", key: "a" }] },
        ],
        headers: [{ source: "/s", headers: [{ key: "A" }] }],
        rewrites: [{ source: "/r" }],
      }),
    );
    expect(converted.redirects).toEqual([]);
    expect(converted.headers).toEqual([]);
    expect(converted.rewrites).toEqual([]);
    expect(converted.notes.map((note) => [note.kind, note.index, note.outcome])).toEqual([
      ["redirect", 1, "skipped"],
      ["redirect", 2, "skipped"],
      ["redirect", 3, "skipped"],
      ["redirect", 4, "skipped"],
      ["redirect", 5, "skipped"],
      ["header", 1, "skipped"],
      ["rewrite", 1, "skipped"],
    ]);
    expect(converted.notes[2]?.reason).toContain("statusCode 418");
  });

  it("converts an entry with unknown keys and names the dropped keys", () => {
    const converted = convertRouting(
      routing({ rewrites: [{ source: "/a", destination: "/b", locale: false, regex: "^/a$" }] }),
    );
    expect(converted.rewrites).toEqual([{ source: "/a", destination: "/b" }]);
    expect(converted.notes).toEqual([
      {
        kind: "rewrite",
        index: 1,
        source: "/a",
        outcome: "dropped",
        reason: "locale, regex have no next.config equivalent",
      },
    ]);
  });

  it("reads a manifest from 0.2 that has no rewrites key", () => {
    const converted = convertRouting({ redirects: [], headers: [] });
    expect(converted.rewrites).toEqual([]);
  });
});

describe("generateRoutingFile", () => {
  function manifest(partial: Partial<Routing>): ManifestV1 {
    return manifestV1Schema.parse({
      schemaVersion: 1,
      project: { name: "demo", root: "." },
      stack: { framework: "nextjs", nextVersion: "15.1.0", packageManager: "pnpm" },
      database: { postgres: { detected: false, hints: { envVarNames: [] } } },
      environment: { variables: [] },
      compliance: { hosting: { region: null } },
      vercel: {
        projectDetected: true,
        crons: [],
        edge: { edgeRoutes: [], middleware: false },
        images: { usesNextImage: false },
        cache: { isrSignals: [], unstableCache: false },
        vendorServices: [],
        routing: routing(partial),
      },
      target: { coolify: { apiUrl: null, teamSlug: null, applicationUuid: null } },
    });
  }

  it("writes nothing without convertible entries", () => {
    expect(generateRoutingFile(manifest({}))).toBeNull();
    expect(generateRoutingFile(manifest({ rewrites: [{ source: "/r" }] }))).toBeNull();
  });

  it("writes three async functions with the converted entries", () => {
    const file = generateRoutingFile(
      manifest({ redirects: [{ source: "/a", destination: "/b" }] }),
    );
    expect(file?.relativePath).toBe(".epsylon/vercel-routing.mjs");
    expect(file?.contents).toContain("export async function redirects() {");
    expect(file?.contents).toContain('"permanent": true');
    expect(file?.contents).toContain("export async function rewrites() {\n  return [];\n}");
  });
});
