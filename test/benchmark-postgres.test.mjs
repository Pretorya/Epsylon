import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import evidence from "../docs/spikes/postgres-0.8.json" with { type: "json" };
import apps from "../scripts/benchmark/apps.json" with { type: "json" };
import { configure, inputs } from "../scripts/benchmark/configure.mjs";
import { markers, postgresRun, review, review08 } from "../scripts/benchmark/postgres.mjs";
import { eligible } from "../scripts/benchmark/report.mjs";
import { runInit } from "../src/commands/init.js";
import { runPlan } from "../src/commands/plan.js";
import { readManifestFile, writeManifestFile } from "../src/manifest/document.js";

const umami = apps.find((a) => a.repo === "umami-software/umami");
const good = {
  mode: "configured",
  startup: 500,
  init: 0,
  plan: 0,
  check: 1,
  build: 0,
  skippedMigration: false,
  risks: [],
  migration: ["./node_modules/.bin/prisma", "migrate", "deploy"],
};
function exercise({
  fail,
  home = 200,
  redirect = true,
  read = "t",
  status = 404,
  valid = true,
  count = "27",
  app = umami,
  result = good,
} = {}) {
  const calls = [];
  function run(cmd, args, options) {
    expect(cmd).toBe("docker");
    calls.push({ args, options });
    const step =
      args[0] === "run"
        ? args[args.indexOf("--name") + 1]
        : args[0] === "exec"
          ? args[1] === "-i"
            ? "sql"
            : args[1] === "t-web"
              ? "probe"
              : "ready"
          : args[0];
    const response = { status: 0, stdout: "", stderr: "" };
    if (fail === "throw" && step === "rm") throw Error("private-value");
    if (fail === "skipped" && step === "t-job") response.stderr = "skipping database migration";
    if (step === fail)
      return {
        ...response,
        status: fail === "ready" ? 124 : 1,
        stderr: "P1001 postgres://private-value",
      };
    if (step === "probe") response.stdout = JSON.stringify([home, redirect, status, valid]);
    if (step === "sql" && options.input.startsWith("SELECT count(")) response.stdout = count;
    if (step === "sql" && options.input.startsWith("SELECT EXISTS")) response.stdout = read;
    return response;
  }
  const record = postgresRun({
    app,
    result,
    tag: "t",
    values: { APP_SECRET: "private-value" },
    run,
    env: { PATH: "/bin" },
  });
  expect(JSON.stringify(record)).not.toContain("private-value");
  return { calls, record };
}

it("limits SQL to reviewed pins and checks history before running jobs", () => {
  expect(apps.filter((a) => !review(a).blocked)).toHaveLength(6);
  expect(review({ ...umami, migration: "drizzle" }).blocked).toBeTruthy();
  expect(review({ ...umami, root: "other" }).blocked).toBeTruthy();
  expect(review({ ...umami, sha: "0".repeat(40) }).blocked).toBeTruthy();
  expect(review(apps.find((a) => a.repo === "shadcn-ui/taxonomy")).blocked).toBe(
    "unsupported-mysql",
  );
  expect(review(apps.find((a) => a.repo === "boxyhq/saas-starter-kit")).blocked).toBe(
    "unsafe-db-push",
  );
  const demo = apps.find((a) => a.repo === "prisma/nextjs-prisma-postgres-demo");
  expect(review(demo)).toEqual({
    blocked: "missing-migration-history",
    externalDependency: "Prisma Accelerate",
  });
  expect(exercise({ app: demo }).calls).toHaveLength(0);
  const dir = mkdtempSync(join(tmpdir(), "epsylon-history-"));
  try {
    expect(review(umami, dir).blocked).toBe("missing-migration-history");
    const path = join(dir, "prisma/migrations");
    mkdirSync(path, { recursive: true });
    for (let i = 0; i < 27; i++) writeFileSync(join(path, `${i}.sql`), "SELECT 1;");
    expect(review(umami, dir).blocked).toBe("unreviewed-sql");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const patch of [
    { risks: ["script"] },
    { skippedMigration: true },
    { migration: ["prisma", "db", "push"] },
    { mode: "original" },
    { plan: 1 },
  ]) {
    const { calls, record } = exercise({ result: { ...good, ...patch } });
    expect(record.blocked).toBeTruthy();
    expect(calls).toHaveLength(0);
  }
  expect(eligible(umami, { ...good, mode: "postgres" })).toBe(false);
});

const chatbot = apps.find((a) => a.repo === "vercel/chatbot");
const boilerplate = apps.find((a) => a.repo === "ixartz/Next-js-Boilerplate");
const drizzle = { ...good, migration: ["./node_modules/.bin/drizzle-kit", "migrate"] };

it.each([
  [chatbot, 307, "POSTGRES_URL", "User"],
  [boilerplate, 200, "DATABASE_URL", "counter"],
])("requires the reviewed Drizzle job and an actual read for $repo", (app, home, key, table) => {
  const result = { ...drizzle, startup: home, guestRedirect: home === 307 };
  const options = { app, result, home, status: 200, count: "1" };
  const { record, calls } = exercise(options);
  expect(record).toMatchObject({ verified: true, operation: table, migrations: 1, cleanup: true });
  const job = calls.find((c) => c.args.includes("t-job") && c.args[0] === "run");
  expect(Object.keys(job.options.env)).toEqual(["PATH", key]);
  const check = calls.find((c) => c.options.input?.startsWith("SELECT EXISTS")).options.input;
  expect(check).toContain("userid='bench'::regrole");
  expect(check).toContain(`"${table}"`);
  for (const patch of [
    { read: "f" },
    { valid: false },
    { count: "0" },
    { status: 307 },
    { fail: "rm" },
    { fail: "skipped" },
  ])
    expect(exercise({ ...options, ...patch }).record.verified).toBe(false);
  for (const patch of [{ startup: "failed" }, { migration: ["drizzle-kit", "push"] }])
    expect(exercise({ ...options, result: { ...result, ...patch } }).calls).toHaveLength(0);
});

it("requires the guest path on both Chatbot controls and an HTTP redirect on the connected root", () => {
  const result = { ...drizzle, startup: 307, guestRedirect: true };
  const options = { app: chatbot, result, home: 307, status: 200, count: "1" };
  expect(exercise({ ...options, home: 200 }).record.failed).toBe("root");
  expect(exercise({ ...options, redirect: false }).record.failed).toBe("root");
  expect(exercise({ ...options, result: { ...result, guestRedirect: false } }).calls).toHaveLength(
    0,
  );
});

it("skips the Neon WebSocket driver and rejects drift in both new SQL histories", () => {
  const stripe = apps.find((a) => a.repo === "mickasmt/next-saas-stripe-starter");
  expect(review(stripe)).toMatchObject({ blocked: "unsupported-neon-websocket" });
  expect(exercise({ app: stripe }).calls).toHaveLength(0);
  const dir = mkdtempSync(join(tmpdir(), "epsylon-new-sql-"));
  try {
    for (const app of [chatbot, boilerplate]) {
      const profile = review(app);
      expect(profile.digest).toMatch(/^[a-f0-9]{64}$/);
      expect(review(app, dir).blocked).toBe("missing-migration-history");
      const folder = join(dir, profile.history);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "unreviewed.sql"), "SELECT 1;");
      expect(review(app, dir).blocked).toBe("unreviewed-sql");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("uses private PostgreSQL, separate disposable credentials and fresh application evidence", () => {
  const { record, calls } = exercise();
  expect(record).toMatchObject({
    ready: true,
    verified: true,
    migrations: 27,
    root: 200,
    status: 404,
    data: true,
    cleanup: true,
  });
  expect(calls[0].args).toEqual([
    "network",
    "create",
    "--internal",
    "--opt",
    "com.docker.network.bridge.gateway_mode_ipv4=isolated",
    "t-net",
  ]);
  const [pg, job, web] = calls.filter((c) => c.args[0] === "run");
  for (const { args, options } of [pg, job, web]) {
    expect(args).toContain("t-net");
    expect(args).not.toContain("-p");
    expect(args).not.toContain("-v");
    expect(args.join(" ")).not.toMatch(/postgresql:\/\/|private-value/);
    expect(options.timeout).toBeGreaterThan(0);
  }
  expect(pg.args).toContain("--tmpfs");
  expect(job.options.env.DATABASE_URL).toBe(web.options.env.DATABASE_URL);
  expect(job.options.env.DATABASE_URL).not.toContain(pg.options.env.POSTGRES_PASSWORD);
  expect(job.options.env.APP_SECRET).toBeUndefined();
  expect(web.options.env.POSTGRES_PASSWORD).toBeUndefined();
  expect(calls.findIndex((c) => c.options.input?.includes("statements_reset"))).toBeLessThan(
    calls.indexOf(web),
  );
  expect(calls.some((c) => c.options.input?.includes('"share"'))).toBe(true);
});

it.each([
  [{ fail: "t-job" }, "migration"],
  [{ fail: "ready" }, "database"],
  [{ fail: "probe" }, "http"],
  [{ fail: "t-web" }, "startup"],
  [{ fail: "skipped" }, "migration"],
  [{ status: 500 }, "data"],
  [{ count: "26" }, "migration"],
  [{ read: "f" }, "data"],
  [{ valid: false }, "data"],
  [{ redirect: false }, "root"],
  [{ home: 500 }, "root"],
])("cleans up after %j and never counts a partial result", (options, failed) => {
  const { record, calls } = exercise(options);
  expect(record).toMatchObject({ failed, verified: false, cleanup: true });
  expect(calls.slice(-4).map((c) => c.args)).toEqual([
    ["rm", "-fv", "t-web"],
    ["rm", "-fv", "t-job"],
    ["rm", "-fv", "t-pg"],
    ["network", "rm", "t-net"],
  ]);
  if (failed === "migration" || failed === "database")
    expect(calls.some((c) => c.args[0] === "run" && c.args.includes("t-web"))).toBe(false);
  if (options.fail === "ready") expect(record.errors).toEqual(["timeout"]);
  if (options.fail === "t-job") expect(record.errors).toEqual(["P1001"]);
});
it("fails verification when cleanup fails and sanitizes unexpected logs", () => {
  const thrown = exercise({ fail: "throw" });
  expect(thrown.calls.at(-1).args).toEqual(["network", "rm", "t-net"]);
  expect(thrown.record.verified).toBe(false);
  expect(exercise({ fail: "rm" }).record).toMatchObject({ cleanup: false, verified: false });
  expect(markers("postgresql://private-value APP_SECRET must be set P1001 P1001")).toEqual([
    "APP_SECRET must be set",
    "P1001",
  ]);
});

it("keeps the Umami hook blocked until the configured job replaces it and passes APP_SECRET at runtime", () => {
  const cwd = mkdtempSync(join(tmpdir(), "epsylon-umami-"));
  try {
    mkdirSync(join(cwd, "prisma/migrations/001"), { recursive: true });
    writeFileSync(join(cwd, "prisma/migrations/001/migration.sql"), "SELECT 1;");
    writeFileSync(join(cwd, "prisma/schema.prisma"), 'datasource db { provider = "postgresql" }');
    mkdirSync(join(cwd, "src"));
    writeFileSync(
      join(cwd, "src/app-secret.ts"),
      "export const getAppSecret = () => process.env.APP_SECRET;",
    );
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        name: "analytics",
        dependencies: { next: "16.1.0", "@prisma/client": "6.0.0" },
        scripts: {
          build: "npm-run-all check:env build:db check:db build:tracker && next build",
          "check:db": "node check-db.js",
        },
      }),
    );
    writeFileSync(
      join(cwd, "check-db.js"),
      "if (!process.env.SKIP_DB_MIGRATION) execSync('prisma migrate deploy');",
    );
    let output = "";
    const io = {
      writeOut: (text) => {
        output += text;
      },
      writeErr: () => {},
    };
    expect(runInit({ cwd, json: true }, io)).toBe(0);
    output = "";
    expect(runPlan({ cwd, json: true }, io)).toBe(1);
    expect(JSON.parse(output).data.migrationRisks).toMatchObject([{ kind: "conditional" }]);
    const file = join(cwd, "epsylon.yaml");
    const manifest = readManifestFile(file);
    configure(umami, cwd, manifest);
    const values = inputs(umami, manifest, "configured");
    expect(values.APP_SECRET).toBeUndefined();
    expect(values.SKIP_DB_CHECK).toBeUndefined();
    expect(values.SKIP_DB_MIGRATION).toBeUndefined();
    writeManifestFile(file, manifest);
    expect(runPlan({ cwd, json: true }, io)).toBe(0);
    expect(readFileSync(join(cwd, ".epsylon/Dockerfile"), "utf8")).toContain(
      'CMD ["./node_modules/.bin/prisma","migrate","deploy"]',
    );
    expect(readFileSync(join(cwd, ".epsylon/docker-compose.yml"), "utf8")).toContain(
      `APP_SECRET: \${APP_SECRET}`,
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("separates the published PostgreSQL evidence from skips and reproduces the two offline failures", () => {
  expect(evidence.profile).toBe("postgres");
  expect(evidence.rows).toHaveLength(apps.length);
  expect(JSON.stringify(evidence)).not.toMatch(/postgres(?:ql)?:\/\/|[0-9a-f]{48}/i);
  const rows = new Map(evidence.rows.map((row) => [row.repo, row]));
  for (const app of apps) {
    const row = rows.get(app.repo);
    expect(row.sha).toBe(app.sha);
    const profile = review08(app);
    if (profile.blocked) {
      expect(row.blocked).toBe(profile.blocked);
      expect(row.postgres).toBeUndefined();
      continue;
    }
    expect(row.postgres).toMatchObject({
      verified: true,
      ready: true,
      migrations: profile.count,
      status: profile.status,
      path: profile.path,
      redirectOK: true,
      expectedRedirect: profile.redirect ?? null,
      data: true,
      cleanup: true,
    });
  }
  expect(evidence.verified).toBe(evidence.rows.filter((row) => row.postgres?.verified).length);
  expect(rows.get(umami.repo)).toMatchObject({
    offline: { startup: 500, errors: ["APP_SECRET must be set"] },
    runtimeControl: { startup: 200 },
  });
  expect(rows.get("lukevella/rallly").offline).toMatchObject({
    startup: 500,
    errors: expect.arrayContaining(["P1001"]),
  });
});
