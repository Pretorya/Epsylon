import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OBJECT_STORAGE_VARIABLES } from "../src/commands/init.js";
import { readManifestFile } from "../src/manifest/document.js";
import { buildProgram } from "../src/program.js";
import { isEuDestination } from "../src/rules/evaluators/declared.js";
import { secretsNotInRepo, thirdPartyDataEu } from "../src/rules/evaluators/static.js";
import { loadBundledRules } from "../src/rules/load.js";

/** `@vercel/blob` to S3-compatible object storage in the EU (#142). */

const fixtures = join(import.meta.dirname, "fixtures");

afterEach(() => {
  process.exitCode = undefined;
});

async function run(...args: string[]) {
  const program = buildProgram({ writeOut: () => {}, writeErr: () => {} }).exitOverride();
  await program.parseAsync(args, { from: "user" });
  return process.exitCode;
}

async function initBlobFixture(): Promise<string> {
  const cwd = mkdtempSync(join(tmpdir(), "epsylon-blob-"));
  cpSync(join(fixtures, "next-vercel-blob"), cwd, { recursive: true });
  expect(await run("init", "--cwd", cwd)).toBe(0);
  return cwd;
}

const thirdParty = () => {
  const rule = loadBundledRules().find((item) => item.id === "third-party-data-eu");
  if (rule === undefined) throw new Error("rule");
  return rule;
};

describe("@vercel/blob", () => {
  it("init declares the S3 variables, keys as secrets, and an undeclared region", async () => {
    const cwd = await initBlobFixture();
    const manifest = readManifestFile(join(cwd, "epsylon.yaml"));
    expect(manifest.vercel.vendorServices).toContainEqual({
      package: "@vercel/blob",
      impact: "blocking",
    });
    for (const variable of OBJECT_STORAGE_VARIABLES) {
      expect(manifest.environment.variables).toContainEqual(variable);
    }
    const secrets = manifest.environment.variables
      .filter((variable) => variable.name.startsWith("S3_") && variable.secret)
      .map((variable) => variable.name);
    expect(secrets).toEqual(["S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"]);
    expect(manifest.compliance.objectStorage).toEqual({ region: null });
  });

  it("init --update adds the undeclared region once, and keeps a declared one", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "epsylon-blob-"));
    cpSync(join(fixtures, "next-postgres-vercel-minimal"), cwd, { recursive: true });
    expect(await run("init", "--cwd", cwd)).toBe(0);
    const path = join(cwd, "epsylon.yaml");
    expect(readManifestFile(path).compliance.objectStorage).toBeUndefined();

    const packagePath = join(cwd, "package.json");
    const packageJson = JSON.parse(readFileSync(packagePath, "utf8"));
    packageJson.dependencies["@vercel/blob"] = "0.27.0";
    writeFileSync(packagePath, JSON.stringify(packageJson), "utf8");
    expect(await run("init", "--update", "--cwd", cwd)).toBe(0);
    expect(readManifestFile(path).compliance.objectStorage).toEqual({ region: null });

    const declared = readFileSync(path, "utf8").replace(
      /objectStorage:\n(\s+)region: null/,
      "objectStorage:\n$1region: fr-par # Scaleway",
    );
    writeFileSync(path, declared, "utf8");
    expect(await run("init", "--update", "--cwd", cwd)).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(declared);
    expect(readManifestFile(path).compliance.objectStorage).toEqual({ region: "fr-par" });
  });

  it("third-party-data-eu flags the package and reports the declared region", async () => {
    const cwd = await initBlobFixture();
    const manifest = readManifestFile(join(cwd, "epsylon.yaml"));

    const undeclared = thirdPartyDataEu(thirdParty(), { cwd, manifest });
    expect(undeclared.outcome).toBe("fail");
    expect(undeclared.message).toContain("@vercel/blob (object storage)");
    expect(undeclared.message).toContain("region is not declared");

    manifest.compliance.objectStorage = { region: "fr-par" };
    expect(thirdPartyDataEu(thirdParty(), { cwd, manifest }).message).toContain(
      "Object storage is declared in fr-par, in the EU.",
    );

    // Once the package is gone, the declared EU region passes and a non-EU one fails.
    const withoutBlob = { cwd: mkdtempSync(join(tmpdir(), "epsylon-blob-")), manifest };
    cpSync(
      join(fixtures, "next-postgres-vercel-minimal", "package.json"),
      join(withoutBlob.cwd, "package.json"),
    );
    expect(thirdPartyDataEu(thirdParty(), withoutBlob)).toMatchObject({ outcome: "pass" });
    manifest.compliance.objectStorage = { region: "us-east-1" };
    expect(thirdPartyDataEu(thirdParty(), withoutBlob)).toMatchObject({
      outcome: "fail",
      message: "Object storage region us-east-1 is not in the EU.",
    });
  });

  it("MIGRATION.md has the Object storage section only with @vercel/blob", async () => {
    const cwd = await initBlobFixture();
    expect(await run("plan", "--cwd", cwd)).toBe(0);
    const runbook = readFileSync(join(cwd, ".epsylon/MIGRATION.md"), "utf8");
    expect(runbook).toContain("## Object storage");
    for (const text of [
      "PutObjectCommand",
      "DeleteObjectCommand",
      "ListObjectsV2Command",
      "S3_PUBLIC_URL",
      "list({ cursor",
      "BLOB_READ_WRITE_TOKEN",
    ]) {
      expect(runbook).toContain(text);
    }
    // The app's put() replaces access: "public". The copy script is private unless asked.
    expect(runbook.match(/ACL: "public-read",$/gm)).toHaveLength(1);
    expect(runbook).toContain(
      'process.env.COPY_PUBLIC === "1" ? { ACL: "public-read" as const } : {}',
    );
    expect(runbook).toContain("if (!response.ok)");
    expect(runbook).toContain("**Public reads.** A new bucket is private");
    expect(runbook).toContain('see "Object storage" below');
    // The runbook passes the secret check: no value, only names.
    const secrets = loadBundledRules().find((item) => item.id === "secrets-not-in-repo");
    if (secrets === undefined) throw new Error("rule");
    const manifest = readManifestFile(join(cwd, "epsylon.yaml"));
    expect(secretsNotInRepo(secrets, { cwd, manifest }).outcome).toBe("pass");

    const other = mkdtempSync(join(tmpdir(), "epsylon-blob-"));
    cpSync(join(fixtures, "next-postgres-vercel-minimal"), other, { recursive: true });
    await run("init", "--cwd", other);
    await run("plan", "--cwd", other);
    expect(readFileSync(join(other, ".epsylon/MIGRATION.md"), "utf8")).not.toContain(
      "## Object storage",
    );
  });
});

describe("isEuDestination", () => {
  it.each([
    ["FR", true],
    ["eu-west-3", true],
    ["europe-west1", true],
    ["fr-par", true],
    ["nl-ams", true],
    ["pl-waw", true],
    ["us-east-1", false],
    ["ch-gva", false],
    ["gra", false],
  ])("%s → %s", (value, expected) => {
    expect(isEuDestination(value)).toBe(expected);
  });
});
