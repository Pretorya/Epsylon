import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildProgram } from "../src/program.js";
import { aggregateCheck } from "../src/rules/aggregate.js";
import type { RuleResult } from "../src/rules/result.js";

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

describe("epsylon check", () => {
  it("runs init, plan, and check on the minimal fixture without writing COMPLIANCE.md", async () => {
    const cwd = copyFixture("next-postgres-vercel-minimal");
    expect((await run("init", "--cwd", cwd)).exitCode).toBe(0);
    expect((await run("plan", "--cwd", cwd)).exitCode).toBe(0);

    const human = await run("check", "--cwd", cwd);
    expect(human.exitCode).toBe(0);
    expect(human.stderr).toBe("");
    expect(human.stdout).toContain("tls-public-entrypoints");
    expect(human.stdout).toContain("pass");
    expect(existsSync(join(cwd, "COMPLIANCE.md"))).toBe(false);
    expect(existsSync(join(cwd, ".epsylon/COMPLIANCE.md"))).toBe(false);

    const json = await run("check", "--cwd", cwd, "--json");
    expect(json.exitCode).toBe(0);
    expect(json.stderr).toBe("");
    const envelope = JSON.parse(json.stdout) as {
      schemaVersion: number;
      command: string;
      status: string;
      data: {
        summary: { pass: number; fail: number; unverifiable: number; not_applicable: number };
        rules: { id: string; outcome: string; evidence: string }[];
        strict?: boolean;
      };
    };
    expect(envelope).toMatchObject({ schemaVersion: 1, command: "check", status: "success" });
    expect(envelope.data.strict).toBeUndefined();
    expect(envelope.data.rules).toHaveLength(9);
    expect(envelope.data.summary.fail).toBe(0);
    expect(envelope.data.rules.find((rule) => rule.id === "tls-public-entrypoints")?.outcome).toBe(
      "pass",
    );
    expect(existsSync(join(cwd, "COMPLIANCE.md"))).toBe(false);
  });

  it("exits 0 by default and 1 in strict mode when error rules are only unverifiable", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "epsylon-check-"));
    writeFileSync(join(cwd, "epsylon.yaml"), manifestYaml("region: null"), "utf8");
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({ dependencies: { next: "15.1.0" } }),
      "utf8",
    );

    const loose = await run("check", "--cwd", cwd, "--json");
    expect(loose.exitCode).toBe(0);
    const looseEnvelope = JSON.parse(loose.stdout) as {
      status: string;
      data: { summary: { unverifiable: number; fail: number }; rules: { outcome: string }[] };
    };
    expect(looseEnvelope.status).toBe("success");
    expect(looseEnvelope.data.summary.fail).toBe(0);
    expect(looseEnvelope.data.summary.unverifiable).toBeGreaterThan(0);

    const strict = await run("check", "--cwd", cwd, "--strict", "--json");
    expect(strict.exitCode).toBe(1);
    const strictEnvelope = JSON.parse(strict.stdout) as {
      status: string;
      data: {
        strict?: boolean;
        rules: { id: string; outcome: string; severity: string }[];
      };
    };
    expect(strictEnvelope.status).toBe("error");
    expect(strictEnvelope.data.strict).toBe(true);
    const region = strictEnvelope.data.rules.find((rule) => rule.id === "hosting-region-eu");
    expect(region).toMatchObject({ outcome: "unverifiable", severity: "error" });
    expect(existsSync(join(cwd, "COMPLIANCE.md"))).toBe(false);
  });

  it.each(["@vercel/analytics", "@sentry/node"])(
    "returns partial when %s causes the only warning failure",
    async (sdk) => {
      const cwd = mkdtempSync(join(tmpdir(), "epsylon-check-"));
      mkdirSync(join(cwd, ".epsylon"));
      writeFileSync(
        join(cwd, ".epsylon/docker-compose.yml"),
        'services:\n  app:\n    ports:\n      - "443:443"\n',
        "utf8",
      );
      writeFileSync(join(cwd, "epsylon.yaml"), manifestYaml("region: FR"), "utf8");
      writeFileSync(
        join(cwd, "package.json"),
        JSON.stringify({ dependencies: { [sdk]: "1.4.1" } }),
        "utf8",
      );

      const checked = await run("check", "--cwd", cwd, "--json");
      expect(checked.exitCode).toBe(1);
      const envelope = JSON.parse(checked.stdout) as { status: string };
      expect(envelope.status).toBe("partial");

      const strict = await run("check", "--cwd", cwd, "--strict", "--json");
      expect(strict.exitCode).toBe(1);
      expect((JSON.parse(strict.stdout) as { status: string }).status).toBe("partial");
    },
  );
});

describe("aggregateCheck", () => {
  it("promotes unverifiable error rules only for the status", () => {
    const results = [
      result("hosting-region-eu", "unverifiable", "error"),
      result("third-party-data-eu", "pass", "warning"),
    ];
    expect(aggregateCheck(results, false).status).toBe("success");
    expect(aggregateCheck(results, true).status).toBe("error");
    expect(aggregateCheck(results, true).summary.unverifiable).toBe(1);
    expect(aggregateCheck(results, true).summary.fail).toBe(0);
  });
});

function result(
  id: RuleResult["id"],
  outcome: RuleResult["outcome"],
  severity: RuleResult["severity"],
): RuleResult {
  return {
    id,
    outcome,
    severity,
    message: outcome,
    evidence: "declared",
  };
}

function manifestYaml(regionLine: string): string {
  return `schemaVersion: 1
project:
  name: demo
  root: .
stack:
  framework: nextjs
  nextVersion: 15.1.0
  packageManager: npm
database:
  postgres:
    detected: false
    hints:
      envVarNames: []
environment:
  variables: []
compliance:
  hosting:
    ${regionLine}
vercel:
  projectDetected: false
  crons: []
  edge:
    edgeRoutes: []
    middleware: false
  images:
    usesNextImage: false
  cache:
    isrSignals: []
    unstableCache: false
  vendorServices: []
  routing:
    redirects: []
    headers: []
target:
  coolify:
    apiUrl: null
    teamSlug: null
    applicationUuid: null
`;
}

function copyFixture(name: string): string {
  const dest = mkdtempSync(join(tmpdir(), "epsylon-check-"));
  cpSync(join(fixtures, name), dest, { recursive: true });
  return dest;
}
