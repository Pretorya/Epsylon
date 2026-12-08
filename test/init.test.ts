import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MANIFEST_EXISTS } from "../src/commands/init.js";
import { readManifestFile } from "../src/manifest/document.js";
import { buildProgram } from "../src/program.js";

const fixtures = join(import.meta.dirname, "fixtures");

async function run(...args: string[]) {
  let stdout = "";
  let stderr = "";
  const program = buildProgram({
    writeOut: (text) => {
      stdout += text;
    },
    writeErr: (text) => {
      stderr += text;
    },
  }).exitOverride();
  await program.parseAsync(args, { from: "user" });
  return { stdout, stderr, exitCode: process.exitCode };
}

afterEach(() => {
  process.exitCode = undefined;
});

describe("epsylon init", () => {
  it("writes a valid manifest for the minimal fixture and refuses a second run", async () => {
    const cwd = copyFixture("next-postgres-vercel-minimal");
    const manifestPath = join(cwd, "epsylon.yaml");

    const first = await run("init", "--cwd", cwd);
    expect(first.exitCode).toBe(0);
    expect(first.stderr).toBe("");
    expect(first.stdout).toContain("epsylon.yaml");

    const manifest = readManifestFile(manifestPath);
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.stack).toEqual({
      framework: "nextjs",
      nextVersion: "15.1.0",
      packageManager: "pnpm",
    });
    expect(manifest.database.postgres.detected).toBe(true);
    expect(manifest.compliance.hosting.region).toBeNull();
    expect(manifest.target.coolify).toEqual({
      apiUrl: null,
      teamSlug: null,
      applicationUuid: null,
    });
    expect(manifest.vercel.projectDetected).toBe(true);
    expect(manifest.environment.variables.map((variable) => variable.name)).toEqual([
      "DATABASE_URL",
      "NEXT_PUBLIC_APP_URL",
      "POSTGRES_URL",
    ]);

    const written = readFileSync(manifestPath, "utf8");
    const second = await run("init", "--cwd", cwd);
    expect(second.exitCode).toBe(1);
    expect(second.stderr).toContain("--force");
    expect(readFileSync(manifestPath, "utf8")).toBe(written);

    writeFileSync(manifestPath, "tampered: true\n", "utf8");
    const forced = await run("init", "--cwd", cwd, "--force");
    expect(forced.exitCode).toBe(0);
    expect(readManifestFile(manifestPath).project.name).toBe("next-postgres-vercel-minimal");
  });

  it("prints manifestPath in the JSON envelope", async () => {
    const cwd = copyFixture("next-postgres-vercel-minimal");
    const { stdout, stderr, exitCode } = await run("init", "--cwd", cwd, "--json");
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    const envelope = JSON.parse(stdout) as {
      schemaVersion: number;
      command: string;
      status: string;
      data: { manifestPath: string; warnings?: string[] };
    };
    expect(envelope).toMatchObject({
      schemaVersion: 1,
      command: "init",
      status: "success",
    });
    expect(envelope.data.manifestPath).toContain("epsylon.yaml");
    expect(envelope.data.warnings).toBeUndefined();
    expect(existsSync(join(cwd, "epsylon.yaml"))).toBe(true);
  });

  it("does not write a manifest for a non-Next.js repo", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "epsylon-init-"));
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({ dependencies: { astro: "5.0.0" } }),
      "utf8",
    );

    const human = await run("init", "--cwd", cwd);
    expect(human.exitCode).toBe(1);
    expect(human.stderr).toContain("not a Next.js app");
    expect(existsSync(join(cwd, "epsylon.yaml"))).toBe(false);

    const json = await run("init", "--cwd", cwd, "--json");
    expect(json.exitCode).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({
      command: "init",
      status: "error",
      errors: [{ code: "UNSUPPORTED_STACK" }],
      data: { detectedFramework: "astro" },
    });
    expect(existsSync(join(cwd, "epsylon.yaml"))).toBe(false);
  });

  it("reports MANIFEST_EXISTS as JSON when the file is already there", async () => {
    const cwd = copyFixture("next-edge-middleware");
    await run("init", "--cwd", cwd);
    const { stdout, exitCode } = await run("init", "--cwd", cwd, "--json");
    expect(exitCode).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({
      command: "init",
      status: "error",
      errors: [{ code: MANIFEST_EXISTS }],
    });
  });

  it("includes a warning when the package manager is unknown", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "epsylon-init-"));
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({ name: "bare", dependencies: { next: "15.1.0" } }),
      "utf8",
    );
    const { stdout, exitCode } = await run("init", "--cwd", cwd, "--json");
    expect(exitCode).toBe(0);
    const envelope = JSON.parse(stdout) as { data: { warnings: string[] } };
    expect(envelope.data.warnings?.some((warning) => warning.includes("Package manager"))).toBe(
      true,
    );
    expect(readManifestFile(join(cwd, "epsylon.yaml")).stack.packageManager).toBe("unknown");
  });
});

describe("epsylon init and crons (ADR-0009)", () => {
  it("declares CRON_SECRET as an optional secret when vercel.json has crons", async () => {
    const cwd = copyFixture("next-vercel-kv-blocking");
    expect((await run("init", "--cwd", cwd)).exitCode).toBe(0);
    const manifest = readManifestFile(join(cwd, "epsylon.yaml"));
    expect(manifest.vercel.crons).toHaveLength(1);
    expect(manifest.environment.variables).toContainEqual({
      name: "CRON_SECRET",
      required: false,
      secret: true,
    });
    const names = manifest.environment.variables.map((variable) => variable.name);
    expect(names).toEqual([...names].sort());
  });

  it("does not add CRON_SECRET without crons", async () => {
    const cwd = copyFixture("next-postgres-vercel-minimal");
    expect((await run("init", "--cwd", cwd)).exitCode).toBe(0);
    const names = readManifestFile(join(cwd, "epsylon.yaml")).environment.variables.map(
      (variable) => variable.name,
    );
    expect(names).not.toContain("CRON_SECRET");
  });
});

function copyFixture(name: string): string {
  const dest = mkdtempSync(join(tmpdir(), "epsylon-init-"));
  cpSync(join(fixtures, name), dest, { recursive: true });
  return dest;
}
