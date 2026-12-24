import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mergeFragments } from "../../src/detectors/merge.js";
import {
  detectStack,
  UNSUPPORTED_STACK,
  UnsupportedStackError,
} from "../../src/detectors/stack.js";
import { manifestV1Schema } from "../../src/manifest/schema.js";

const fixtures = join(import.meta.dirname, "..", "fixtures");
const stackSchema = manifestV1Schema.pick({ project: true, stack: true });

describe("mergeFragments", () => {
  it("merges project and stack from separate fragments", () => {
    const merged = mergeFragments(
      { project: { name: "demo", root: "." } },
      {
        stack: {
          framework: "nextjs",
          nextVersion: "15.1.0",
          packageManager: "pnpm",
        },
      },
    );

    expect(merged).toEqual({
      project: { name: "demo", root: "." },
      stack: { framework: "nextjs", nextVersion: "15.1.0", packageManager: "pnpm" },
    });
  });

  it("deep-merges nested objects and replaces arrays", () => {
    expect(
      mergeFragments(
        { database: { postgres: { detected: true } } },
        { database: { postgres: { hints: { envVarNames: ["DATABASE_URL"] } } } },
      ),
    ).toEqual({
      database: {
        postgres: { detected: true, hints: { envVarNames: ["DATABASE_URL"] } },
      },
    });

    expect(mergeFragments({ tags: ["a"] }, { tags: ["b", "c"] })).toEqual({ tags: ["b", "c"] });
  });
});

describe("detectStack", () => {
  it("reads the minimal fixture", () => {
    expect(detectStack(join(fixtures, "next-postgres-vercel-minimal"))).toEqual({
      project: { name: "next-postgres-vercel-minimal", root: "." },
      stack: {
        framework: "nextjs",
        nextVersion: "15.1.0",
        packageManager: "pnpm",
        packageManagerVersion: "9.15.0",
      },
    });
  });

  it("reads the edge fixture", () => {
    expect(detectStack(join(fixtures, "next-edge-middleware"))).toEqual({
      project: { name: "next-edge-middleware", root: "." },
      stack: {
        framework: "nextjs",
        nextVersion: "15.2.0",
        packageManager: "npm",
        packageManagerVersion: "10.9.2",
      },
    });
  });

  it("reads the kv fixture", () => {
    expect(detectStack(join(fixtures, "next-vercel-kv-blocking"))).toEqual({
      project: { name: "next-vercel-kv-blocking", root: "." },
      stack: {
        framework: "nextjs",
        nextVersion: "15.0.0",
        packageManager: "yarn",
        packageManagerVersion: "1.22.22",
      },
    });
  });

  it("produces fragments that match the manifest schema", () => {
    for (const name of [
      "next-postgres-vercel-minimal",
      "next-edge-middleware",
      "next-vercel-kv-blocking",
    ]) {
      expect(stackSchema.parse(detectStack(join(fixtures, name)))).toEqual(
        detectStack(join(fixtures, name)),
      );
    }
  });

  it("accepts next in devDependencies and falls back to the directory name", () => {
    const cwd = tempRepo({
      devDependencies: { next: "15.1.0" },
      packageManager: "bun@1.2.0",
    });

    const detected = detectStack(cwd);
    expect(detected.stack).toEqual({
      framework: "nextjs",
      nextVersion: "15.1.0",
      packageManager: "bun",
      packageManagerVersion: "1.2.0",
    });
    expect(detected.project.root).toBe(".");
    expect(detected.project.name).toBe(cwd.split("/").at(-1));
  });

  it("lets the lockfile win over packageManager", () => {
    const cwd = tempRepo(
      { dependencies: { next: "15.1.0" }, packageManager: "npm@10.9.2" },
      { "pnpm-lock.yaml": "lockfileVersion: '9.0'\n", "yarn.lock": "# yarn lockfile v1\n" },
    );

    expect(detectStack(cwd).stack.packageManager).toBe("pnpm");
  });

  it("reports an unknown manager when nothing identifies one", () => {
    const cwd = tempRepo({ dependencies: { next: "15.1.0" }, name: "bare-next" });
    expect(detectStack(cwd).stack.packageManager).toBe("unknown");
    expect(detectStack(cwd).stack.nextVersion).toBe("15.1.0");
  });

  it("rejects a non-Next repository with UNSUPPORTED_STACK", () => {
    const astro = expectUnsupported(tempRepo({ dependencies: { astro: "5.0.0" }, name: "star" }));
    expect(astro.code).toBe(UNSUPPORTED_STACK);
    expect(astro.detectedFramework).toBe("astro");
    expect(astro.message).toBe("This repository is not a Next.js app (detected astro).");

    const remix = expectUnsupported(
      tempRepo({ dependencies: { "@remix-run/react": "2.15.0" }, name: "songs" }),
    );
    expect(remix.detectedFramework).toBe("remix");

    const empty = expectUnsupported(tempRepo());
    expect(empty.detectedFramework).toBeUndefined();
    expect(empty.message).toBe("This repository is not a Next.js app (no package.json).");

    const broken = tempRepo();
    writeFileSync(join(broken, "package.json"), "{", "utf8");
    expect(expectUnsupported(broken).message).toBe(
      "This repository is not a Next.js app (package.json is not valid JSON).",
    );
  });
});

function tempRepo(
  packageJson?: Record<string, unknown>,
  files: Record<string, string> = {},
): string {
  const cwd = mkdtempSync(join(tmpdir(), "epsylon-stack-"));
  if (packageJson !== undefined) {
    writeFileSync(join(cwd, "package.json"), JSON.stringify(packageJson), "utf8");
  }
  for (const [name, contents] of Object.entries(files)) {
    mkdirSync(join(cwd, name, ".."), { recursive: true });
    writeFileSync(join(cwd, name), contents, "utf8");
  }
  return cwd;
}

function expectUnsupported(cwd: string): UnsupportedStackError {
  try {
    detectStack(cwd);
  } catch (error) {
    expect(error).toBeInstanceOf(UnsupportedStackError);
    return error as UnsupportedStackError;
  }
  throw new Error("expected UNSUPPORTED_STACK");
}
