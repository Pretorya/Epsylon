import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mergeEnv, parseDotenv, readEnvFile } from "../src/env-file.js";
import { type ManifestV1, manifestV1Schema } from "../src/manifest/schema.js";
import { DeployPrerequisiteError } from "../src/targets/errors.js";

function parse(text: string): Record<string, string> {
  return Object.fromEntries(parseDotenv(text, ".env"));
}

describe("parseDotenv", () => {
  it("reads plain, exported, commented and empty values", () => {
    expect(
      parse(
        [
          "# comment",
          "",
          "A=1",
          "export B=two words  ",
          "C=value # trailing comment",
          "D=",
          "E=a#b",
          "  F = spaced",
        ].join("\n"),
      ),
    ).toEqual({ A: "1", B: "two words", C: "value", D: "", E: "a#b", F: "spaced" });
  });

  it("keeps single quotes literal and unescapes double quotes", () => {
    expect(
      parse(
        [
          `S='a\\nb $HOME # not a comment'`,
          `Q="line1\\nline2 \\"quoted\\" back\\\\slash \\$x" # comment`,
        ].join("\n"),
      ),
    ).toEqual({ S: "a\\nb $HOME # not a comment", Q: 'line1\nline2 "quoted" back\\slash $x' });
  });

  it("reads quoted values over several lines, as vercel env pull writes keys", () => {
    const text = `KEY="-----BEGIN KEY-----\nabc\n-----END KEY-----"\nNEXT=1\r\n`;
    expect(parse(text)).toEqual({ KEY: "-----BEGIN KEY-----\nabc\n-----END KEY-----", NEXT: "1" });
  });

  it("lets a later key win and ignores a byte order mark", () => {
    expect(parse("\uFEFFA=1\nA=2\n")).toEqual({ A: "2" });
  });

  it("names the line of a malformed entry and never its value", () => {
    const cases: [string, string][] = [
      ["A=1\nno-equals-here", ".env:2: expected KEY=value."],
      ["1BAD=secret-value", ".env:1: the name must be letters, digits and _."],
      ['A="secret-value', '.env:1: the " quote is not closed.'],
      ["A='secret-value' tail", ".env:1: unexpected text after the closing quote."],
    ];
    for (const [text, message] of cases) {
      let error: unknown;
      try {
        parseDotenv(text, ".env");
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(DeployPrerequisiteError);
      expect((error as Error).message).toBe(message);
      expect((error as Error).message).not.toContain("secret-value");
    }
  });
});

function manifest(postgres: boolean): ManifestV1 {
  return manifestV1Schema.parse({
    schemaVersion: 1,
    project: { name: "demo", root: "." },
    stack: { framework: "nextjs", nextVersion: "15.1.0", packageManager: "pnpm" },
    database: { postgres: { detected: postgres, hints: { envVarNames: [] } } },
    environment: {
      variables: [
        { name: "COOLIFY_TOKEN", required: true, secret: true },
        { name: "API_TOKEN", required: true, secret: true },
      ],
    },
    compliance: { hosting: { region: "FR" } },
    vercel: {
      projectDetected: false,
      crons: [],
      edge: { edgeRoutes: [], middleware: false },
      images: { usesNextImage: false },
      cache: { isrSignals: [], unstableCache: false },
      vendorServices: [],
      routing: { redirects: [], headers: [] },
    },
    target: { coolify: { apiUrl: null, teamSlug: null, applicationUuid: null } },
  });
}

describe("readEnvFile", () => {
  it("keeps the manifest's names and never COOLIFY_TOKEN", () => {
    const dir = mkdtempSync(join(tmpdir(), "epsylon-envfile-"));
    const path = join(dir, ".env");
    writeFileSync(path, "API_TOKEN=a\nCOOLIFY_TOKEN=t\nPOSTGRES_PASSWORD=p\nOTHER=o\n");

    const result = readEnvFile(path, ".env", manifest(false));
    expect(result.values).toEqual({ API_TOKEN: "a" });
    expect(result.used).toEqual(["API_TOKEN"]);
    expect(result.ignored).toEqual(["COOLIFY_TOKEN", "OTHER", "POSTGRES_PASSWORD"]);
    expect(result.setByDeploy).toEqual([]);
    expect(result.trackedByGit).toBe(false);
  });

  it("drops the connection variables deploy sets for the Coolify Postgres (ADR-0011)", () => {
    const dir = mkdtempSync(join(tmpdir(), "epsylon-envfile-"));
    const path = join(dir, ".env");
    // As from `vercel env pull`: the old database's URL.
    writeFileSync(path, "API_TOKEN=a\nDATABASE_URL=postgres://old\nPOSTGRES_PASSWORD=p\n");

    const withPostgres = readEnvFile(path, ".env", manifest(true));
    expect(withPostgres.values).toEqual({ API_TOKEN: "a" });
    expect(withPostgres.setByDeploy).toEqual(["DATABASE_URL"]);
    expect(withPostgres.ignored).toEqual(["POSTGRES_PASSWORD"]);
  });

  it("drops legacy direct aliases from a source file but preserves a replica URL (#195)", () => {
    const path = join(mkdtempSync(join(tmpdir(), "epsylon-envfile-")), ".env");
    const app = manifest(true);
    app.database.postgres.hints.envVarNames.push("POSTGRES_REPLICA_URL");
    for (const name of ["DIRECT_URL", "POSTGRES_REPLICA_URL"]) {
      app.environment.variables.push({ name, required: true, secret: true });
    }
    writeFileSync(path, "DIRECT_URL=old\nPOSTGRES_REPLICA_URL=replica\n");
    const result = readEnvFile(path, ".env", app);
    expect(result.setByDeploy).toEqual(["DIRECT_URL"]);
    expect(result.values).toEqual({ POSTGRES_REPLICA_URL: "replica" });
  });

  it("says when git tracks the file", () => {
    const dir = mkdtempSync(join(tmpdir(), "epsylon-envfile-git-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
    git("init", "-q");
    writeFileSync(join(dir, ".env"), "API_TOKEN=a\n");
    expect(readEnvFile(join(dir, ".env"), ".env", manifest(false)).trackedByGit).toBe(false);
    git("add", ".env");
    expect(readEnvFile(join(dir, ".env"), ".env", manifest(false)).trackedByGit).toBe(true);
  });
});

describe("mergeEnv", () => {
  it("keeps non-empty process values and fills unset or empty ones from the file", () => {
    expect(mergeEnv({ A: "env", B: "", C: "keep" }, { A: "file", B: "file", D: "file" })).toEqual({
      A: "env",
      B: "file",
      C: "keep",
      D: "file",
    });
  });
});
