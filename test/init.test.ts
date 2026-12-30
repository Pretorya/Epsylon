import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MANIFEST_EXISTS } from "../src/commands/init.js";
import { readManifestFile, writeManifestFile } from "../src/manifest/document.js";
import { coolifyBlock } from "../src/manifest/host.js";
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

describe("pnpm workspaces (#191)", () => {
  function workspace() {
    const dir = mkdtempSync(join(tmpdir(), "epsylon-workspace-"));
    cpSync(join(import.meta.dirname, "e2e/pnpm-turbo"), dir, { recursive: true });
    return dir;
  }

  it("lists matching apps without creating a root manifest or choosing a sibling", async () => {
    const root = workspace();
    const single = await run("init", "--cwd", root);
    expect(single.exitCode).toBe(0);
    expect(single.stdout).toContain("epsylon init --cwd apps/web");
    expect(single.stdout).not.toContain("packages/shared");
    for (const path of ["apps/docs", "apps/demo", "unlisted", "node_modules/fake"]) {
      mkdirSync(join(root, path), { recursive: true });
      writeFileSync(
        join(root, path, "package.json"),
        JSON.stringify({ devDependencies: { next: "16" } }),
      );
    }
    writeFileSync(
      join(root, "pnpm-workspace.yaml"),
      "packages: ['./apps/*', '!apps/demo', 'packages/*']\n",
    );
    const result = await run("init", "--cwd", root, "--json");
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: "success",
      data: { apps: ["apps/docs", "apps/web"] },
    });
    expect(existsSync(join(root, "epsylon.yaml"))).toBe(false);
    expect(existsSync(join(root, "apps/web/epsylon.yaml"))).toBe(false);
    const excluded = join(root, "apps/demo");
    expect((await run("init", "--cwd", excluded)).exitCode).toBe(0);
    expect(readManifestFile(join(excluded, "epsylon.yaml")).project.root).toBe(".");
  });

  it("refuses to build a pnpm workspace with a conflicting package manager", async () => {
    const app = join(workspace(), "apps/web");
    expect((await run("init", "--cwd", app)).exitCode).toBe(0);
    const file = join(app, "epsylon.yaml");
    const manifest = readManifestFile(file);
    manifest.stack.packageManager = "npm";
    writeManifestFile(file, manifest);
    const result = await run("plan", "--cwd", app);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("requires a pnpm workspace");
    expect(existsSync(join(app, ".epsylon"))).toBe(false);
  });

  it("updates older app-local manifests from the root lockfile and preserves the user's name", async () => {
    const root = workspace();
    const app = join(root, "apps/web");
    const file = join(app, "epsylon.yaml");
    const rootPackage = join(root, "package.json");
    const { devDependencies } = JSON.parse(readFileSync(rootPackage, "utf8"));
    writeFileSync(rootPackage, JSON.stringify({ devDependencies, engines: { node: "24.x" } }));
    const result = await run("init", "--cwd", app, "--json");
    expect(JSON.parse(result.stdout).data.warnings).toBeUndefined();
    const manifest = readManifestFile(file);
    expect(manifest.project).toEqual({ name: "web", root: "apps/web" });
    expect(manifest.stack).toMatchObject({
      packageManager: "pnpm",
      packageManagerVersion: "10",
      nodeVersion: "24",
      installFiles: ["pnpm-workspace.yaml"],
    });
    manifest.project = { name: "custom", root: "." };
    manifest.stack.packageManager = "unknown";
    delete manifest.stack.packageManagerVersion;
    writeManifestFile(file, manifest);
    writeFileSync(rootPackage, JSON.stringify({ devDependencies, packageManager: "pnpm@10.33.0" }));
    expect((await run("init", "--update", "--cwd", app)).exitCode).toBe(0);
    expect(readManifestFile(file)).toMatchObject({
      project: { name: "custom", root: "apps/web" },
      stack: { packageManager: "pnpm", packageManagerVersion: "10.33.0" },
    });
    expect(
      JSON.parse((await run("init", "--update", "--cwd", app, "--json")).stdout).data.updated,
    ).toBe(false);
  });

  it.each([
    ["coolify", "."],
    ["dokploy", "../../.."],
  ])("builds from the workspace for %s", async (host, context) => {
    const root = workspace();
    const app = join(root, "apps/web");
    expect((await run("init", "--cwd", app, "--target", host)).exitCode).toBe(0);
    const file = join(app, "epsylon.yaml");
    const manifest = readManifestFile(file);
    manifest.database.migrations = "prisma";
    writeManifestFile(file, manifest);
    expect((await run("plan", "--cwd", app)).exitCode).toBe(0);
    expect(existsSync(join(root, ".epsylon"))).toBe(false);
    const generated = (path: string) => readFileSync(join(app, ".epsylon", path), "utf8");
    const dockerfile = generated("Dockerfile");
    expect(dockerfile).toContain("pnpm@10.33.0");
    expect(dockerfile).toContain("pnpm install --frozen-lockfile");
    const generate = "RUN pnpm --dir ./packages/database exec prisma generate";
    expect(manifest.stack.prismaGenerators).toEqual(["packages/database"]);
    expect(dockerfile).toContain(`RUN pnpm install --frozen-lockfile\n${generate}\n`);
    expect(dockerfile.indexOf(generate)).toBeLessThan(dockerfile.indexOf("FROM deps AS migrator"));
    expect(dockerfile).toContain("pnpm --filter '{./apps/web}...' run build");
    expect(dockerfile).toContain("FROM deps AS migrator\nWORKDIR /app/apps/web");
    expect(dockerfile).toContain("/app/apps/web/.next/static ./apps/web/.next/static");
    expect(dockerfile).toContain('CMD ["node", "apps/web/server.js"]');
    for (const name of ["docker-compose.yml", "docker-compose.migrate.yml"]) {
      expect(generated(name)).toContain(
        `context: ${context}\n      dockerfile: apps/web/.epsylon/Dockerfile`,
      );
    }
    expect(generated("MIGRATION.md")).toContain("outputFileTracingRoot");
    expect(generated("MIGRATION.md")).toContain(
      "-f apps/web/.epsylon/docker-compose.yml -f apps/web/.epsylon/docker-compose.local.yml",
    );
  });

  it("tracks transitive Prisma packages and removes stale generation when install takes over", async () => {
    const root = workspace();
    const cwd = join(root, "apps/web");
    const file = join(cwd, "epsylon.yaml");
    const db = join(root, "packages/database/package.json");
    const shared = join(root, "packages/shared/package.json");
    const web = join(cwd, "package.json");
    const pkg = JSON.parse(readFileSync(web, "utf8"));
    delete pkg.dependencies["@example/database"];
    writeFileSync(web, JSON.stringify(pkg));
    expect((await run("init", "--cwd", cwd)).exitCode).toBe(0);
    expect(readManifestFile(file).stack.prismaGenerators).toBeUndefined();
    expect((await run("plan", "--cwd", cwd)).exitCode).toBe(0);
    const docker = () => readFileSync(join(cwd, ".epsylon/Dockerfile"), "utf8");
    expect(docker()).not.toContain("prisma generate");

    const sharedPkg = JSON.parse(readFileSync(shared, "utf8"));
    sharedPkg.dependencies = { "@example/database": "workspace:*" };
    writeFileSync(shared, JSON.stringify(sharedPkg));
    const database = JSON.parse(readFileSync(db, "utf8"));
    database.dependencies["@example/shared"] = "workspace:*";
    writeFileSync(db, JSON.stringify(database));
    const update = () => run("init", "--update", "--cwd", cwd);
    expect((await update()).exitCode).toBe(0);
    expect(readManifestFile(file).stack.prismaGenerators).toEqual(["packages/database"]);
    database.scripts.postinstall = "pnpm run db:generate";
    writeFileSync(db, JSON.stringify(database));
    expect((await update()).exitCode).toBe(0);
    expect(readManifestFile(file).stack.prismaGenerators).toBeUndefined();
    expect((await run("plan", "--cwd", cwd)).exitCode).toBe(0);
    expect(docker()).not.toContain("prisma generate");
    database.scripts.postinstall = "prisma generate && prisma db push";
    writeFileSync(db, JSON.stringify(database));
    const unsafe = await run("plan", "--cwd", cwd);
    expect(unsafe.exitCode).toBe(1);
    expect(unsafe.stderr).toContain("packages/database/package.json scripts.postinstall");
  });

  it("respects filtered root generation hooks and checks migrations in the selected package", async () => {
    const root = workspace();
    const cwd = join(root, "apps/web");
    const file = join(root, "package.json");
    const pkg = JSON.parse(readFileSync(file, "utf8"));
    pkg.scripts.postinstall = "pnpm --filter @example/database run db:generate";
    writeFileSync(file, JSON.stringify(pkg));
    expect((await run("init", "--cwd", cwd)).exitCode).toBe(0);
    expect(readManifestFile(join(cwd, "epsylon.yaml")).stack.prismaGenerators).toBeUndefined();
    pkg.scripts.postinstall = "pnpm --filter ./packages/database exec prisma generate";
    writeFileSync(file, JSON.stringify(pkg));
    expect((await run("init", "--update", "--cwd", cwd, "--json")).stdout).toContain(
      '"updated":false',
    );
    const db = join(root, "packages/database/package.json");
    const database = JSON.parse(readFileSync(db, "utf8"));
    database.scripts["db:deploy"] = "prisma migrate deploy";
    writeFileSync(db, JSON.stringify(database));
    pkg.scripts.postinstall = "pnpm --filter @example/database run db:deploy";
    writeFileSync(file, JSON.stringify(pkg));
    const result = await run("plan", "--cwd", cwd);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("packages/database/package.json scripts.db:deploy");
  });

  it("rejects workspace generator paths that escape the repository or inject a command", async () => {
    const cwd = join(workspace(), "apps/web");
    expect((await run("init", "--cwd", cwd)).exitCode).toBe(0);
    const file = join(cwd, "epsylon.yaml");
    const manifest = readManifestFile(file);
    for (const dir of [
      "../out",
      "packages/../db",
      "/outside",
      "db && whoami",
      "-C",
      "packages/db\nRUN echo",
    ]) {
      manifest.stack.prismaGenerators = [dir];
      expect(() => writeManifestFile(file, manifest)).toThrow();
    }
  });
});

describe("programmatic Vercel configuration (#190)", () => {
  it("warns without executing vercel.ts and keeps cron and routing data on update", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "epsylon-vercel-ts-"));
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ dependencies: { next: "16" } }));
    const ts = join(cwd, "vercel.ts");
    const config = join(cwd, "vercel.json");
    const file = join(cwd, "epsylon.yaml");
    const code = 'throw new Error("never execute this configuration");';
    writeFileSync(ts, code);
    const warning = /vercel\.ts.*[Cc]rons.*redirects.*headers.*rewrites/;
    const init = await run("init", "--cwd", cwd);
    expect(init.exitCode).toBe(0);
    expect(init.stderr).toMatch(warning);
    expect(readManifestFile(file).vercel.projectDetected).toBe(true);
    const fresh = await run("init", "--force", "--cwd", cwd, "--json");
    expect(JSON.parse(fresh.stdout).data.warnings.join(" ")).toMatch(warning);
    expect(fresh.stderr).toBe("");

    rmSync(ts);
    const routes = [{ source: "/old", destination: "/new" }];
    writeFileSync(
      config,
      JSON.stringify({
        crons: [{ path: "/api/job", schedule: "0 1 * * *" }],
        redirects: routes,
        rewrites: routes,
        headers: [{ source: "/api", headers: [] }],
      }),
    );
    expect((await run("init", "--update", "--cwd", cwd)).exitCode).toBe(0);
    const before = readManifestFile(file).vercel;
    expect(before.crons).toHaveLength(1);
    rmSync(config);
    writeFileSync(ts, code);
    const update = await run("init", "--update", "--cwd", cwd, "--json");
    expect(update.exitCode).toBe(0);
    expect(JSON.parse(update.stdout).data.warnings.join(" ")).toMatch(warning);
    expect(update.stderr).toBe("");
    expect(readManifestFile(file).vercel).toEqual(before);
    writeFileSync(config, "{}");
    const both = await run("init", "--update", "--cwd", cwd);
    expect(both.stderr).toMatch(warning);
    expect(readManifestFile(file).vercel).toEqual(before);
  });
});

describe("database selection (#187)", () => {
  function repository(driver?: string) {
    const cwd = mkdtempSync(join(tmpdir(), "epsylon-dialect-"));
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        name: "shop",
        dependencies: { next: "16.1.0", ...(driver ? { [driver]: "1.0.0" } : {}) },
      }),
    );
    writeFileSync(join(cwd, ".env.example"), "DATABASE_URL=never-print-this");
    return cwd;
  }

  it.each([
    ["mysql2", "MySQL"],
    ["mysql", "MySQL"],
    ["@planetscale/database", "MySQL"],
    ["better-sqlite3", "SQLite"],
    ["sqlite3", "SQLite"],
    ["@libsql/client", "SQLite"],
  ])(
    "warns about %s and omits the Postgres service and copy instructions",
    async (driver, engine) => {
      const cwd = repository(driver);
      const result = await run("init", "--cwd", cwd, "--json");
      expect(result.exitCode).toBe(0);
      const warnings = JSON.parse(result.stdout).data.warnings.join(" ");
      expect(warnings).toContain(engine);
      expect(warnings).toContain("not supported");
      expect(result.stdout).not.toContain("never-print-this");
      const manifest = readManifestFile(join(cwd, "epsylon.yaml"));
      expect(manifest.database.postgres.detected).toBe(false);
      expect(manifest.environment.variables.map((v) => v.name)).toContain("DATABASE_URL");
      expect((await run("plan", "--cwd", cwd)).exitCode).toBe(0);
      expect(existsSync(join(cwd, ".epsylon/docker-compose.local.yml"))).toBe(false);
      const guide = readFileSync(join(cwd, ".epsylon/MIGRATION.md"), "utf8");
      expect(guide).not.toContain("pg_dump");
      expect(guide).toContain("arrange any data transfer separately");
    },
  );

  it.each(["mysql", "sqlite"])(
    "prefers the Prisma %s datasource and skips automatic migrations",
    async (provider) => {
      const cwd = repository(provider === "mysql" ? "mysql2" : "pg");
      mkdirSync(join(cwd, "prisma/migrations/001"), { recursive: true });
      writeFileSync(join(cwd, "prisma/migrations/001/migration.sql"), "SELECT 1");
      writeFileSync(
        join(cwd, "prisma/schema.prisma"),
        `// provider = "postgresql"\ndatasource db {\n provider = "${provider}"\n url = env("DATABASE_URL")\n}`,
      );
      const result = await run("init", "--cwd", cwd);
      expect(result.stderr).toMatch(/(MySQL|SQLite) detected/);
      const path = join(cwd, "epsylon.yaml");
      const manifest = readManifestFile(path);
      expect(manifest.database.postgres.detected).toBe(false);
      expect(manifest.database.migrations).toBeUndefined();
      manifest.database.postgres.detected = true;
      writeManifestFile(path, manifest);
      const update = await run("init", "--update", "--cwd", cwd);
      expect(update.stderr).toContain("not supported");
      expect(readManifestFile(path).database.postgres.detected).toBe(false);
    },
  );

  it.each(["sqlite", "mysql", "turso"])(
    "reads a static Drizzle %s dialect without executing config",
    async (dialect) => {
      const cwd = repository("pg");
      writeFileSync(
        join(cwd, "drizzle.config.ts"),
        `throw Error("do not execute"); export default defineConfig({dialect:'${dialect}',dbCredentials:{url:process.env.DATABASE_URL}})`,
      );
      const result = await run("init", "--cwd", cwd);
      expect(result.stderr).toContain(dialect === "mysql" ? "MySQL" : "SQLite");
      expect(readManifestFile(join(cwd, "epsylon.yaml")).database.postgres.detected).toBe(false);
    },
  );

  it.each([
    ["schema.prisma", 'datasource db { provider = "postgresql" }'],
    ["drizzle.config.mjs", "/* dialect: 'mysql' */ export default {dialect:'postgresql'}"],
  ])("recognises PostgreSQL in %s even without a URL", async (file, config) => {
    const cwd = repository("sqlite3");
    writeFileSync(join(cwd, ".env.example"), "");
    writeFileSync(join(cwd, file), config);
    const result = await run("init", "--cwd", cwd);
    expect(result.stderr).not.toMatch(/SQLite|MySQL/);
    expect(readManifestFile(join(cwd, "epsylon.yaml")).database.postgres.detected).toBe(true);
  });

  it("keeps the DATABASE_URL fallback but preserves a manual opt-out and major on refresh", async () => {
    const cwd = repository();
    const path = join(cwd, "epsylon.yaml");
    await run("init", "--cwd", cwd);
    const manifest = readManifestFile(path);
    expect(manifest.database.postgres.detected).toBe(true);
    manifest.database.postgres.detected = false;
    manifest.database.postgres.major = 18;
    writeManifestFile(path, manifest);
    expect((await run("init", "--update", "--cwd", cwd)).exitCode).toBe(0);
    expect(readManifestFile(path).database.postgres).toMatchObject({ detected: false, major: 18 });
    writeFileSync(join(cwd, "schema.prisma"), 'datasource db { provider = "postgresql" }');
    const changed = await run("init", "--update", "--cwd", cwd);
    expect(changed.stderr).toContain("set database.postgres.detected to false");
    expect(readManifestFile(path).database.postgres).toMatchObject({ detected: true, major: 18 });
  });

  it("protects a manually configured migration when the provider changes", async () => {
    const cwd = repository();
    const path = join(cwd, "epsylon.yaml");
    await run("init", "--cwd", cwd);
    const manifest = readManifestFile(path);
    manifest.database.migrations = ["node", "tasks/migrate.js"];
    writeManifestFile(path, manifest);
    writeFileSync(join(cwd, "schema.prisma"), 'datasource db { provider = "mysql" }');
    const update = await run("init", "--cwd", cwd, "--update");
    expect(update.exitCode).not.toBe(0);
    expect(update.stderr).toContain("Set database.migrations to null");
    expect(readManifestFile(path)).toEqual(manifest);
  });
});

it("refreshes Vercel and Accelerate notes while keeping user flags (#194, #195)", async () => {
  const cwd = copyFixture("next-edge-middleware");
  const source = join(cwd, "db.ts");
  const path = join(cwd, "epsylon.yaml");
  writeFileSync(
    source,
    'import {withAccelerate} from "@prisma/extension-accelerate"; process.env.VERCEL_REGION; process.env.APP_KEY;',
  );
  const init = await run("init", "--cwd", cwd, "--json");
  expect(JSON.parse(init.stdout).data.warnings.join(" ")).toContain("Prisma Accelerate");
  const manifest = readManifestFile(path);
  expect(manifest.environment.vercelVariables).toEqual(["VERCEL_REGION"]);
  manifest.environment.variables = [
    { name: "APP_KEY", required: false, secret: true },
    { name: "NODE_ENV", required: true, secret: false },
  ];
  writeManifestFile(path, manifest);
  const update = await run("init", "--cwd", cwd, "--update");
  expect(update.stderr).toContain("Prisma Accelerate");
  expect(readManifestFile(path).environment.variables).toEqual([
    { name: "APP_KEY", required: false, secret: true },
  ]);
  expect((await run("plan", "--cwd", cwd)).exitCode).toBe(0);
  const guide = readFileSync(join(cwd, ".epsylon/MIGRATION.md"), "utf8");
  expect(guide).toContain("VERCEL_REGION");
  expect(guide).toContain("@prisma/client/edge");
  expect(guide).toContain("P6001");
  expect(guide).toContain("cacheStrategy");
  expect(guide).toContain("prisma generate");
  writeFileSync(source, "process.env.APP_KEY");
  expect((await run("init", "--cwd", cwd, "--update")).exitCode).toBe(0);
  expect(readFileSync(path, "utf8")).not.toMatch(/VERCEL_REGION|prismaAccelerate/);
  expect((await run("init", "--cwd", cwd, "--update")).stdout).toContain("is up to date");
});

describe("epsylon init --target (ADR-0012)", () => {
  it("writes the host's block, and --force keeps it", async () => {
    const cwd = copyFixture("next-postgres-vercel-minimal");
    const path = join(cwd, "epsylon.yaml");
    expect((await run("init", "--target", "dokploy", "--cwd", cwd)).exitCode).toBe(0);
    expect(readManifestFile(path).target).toEqual({ dokploy: { apiUrl: null, composeId: null } });

    await run("init", "--force", "--cwd", cwd);
    expect(readManifestFile(path).target).toHaveProperty("dokploy");
    await run("init", "--force", "--target", "coolify", "--cwd", cwd);
    expect(readManifestFile(path).target).toHaveProperty("coolify");
    writeFileSync(path, "not: a manifest");
    await run("init", "--force", "--cwd", cwd);
    expect(readManifestFile(path).target).toHaveProperty("coolify");
  });

  it("refuses an unknown host, and --update with --target", async () => {
    const cwd = copyFixture("next-postgres-vercel-minimal");
    const unknown = await run("init", "--target", "heroku", "--cwd", cwd);
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stderr).toContain('Unknown host "heroku". --target takes coolify or dokploy.');
    const update = await run("init", "--update", "--target", "dokploy", "--json", "--cwd", cwd);
    expect(JSON.parse(update.stdout).errors[0].code).toBe("INIT_FAILED");
  });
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
      packageManagerVersion: "9.15.0",
    });
    expect(manifest.database.postgres.detected).toBe(true);
    expect(manifest.compliance.hosting.region).toBeNull();
    expect(coolifyBlock(manifest)).toEqual({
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

describe("epsylon init --update", () => {
  function editManifest(cwd: string, edit: (text: string) => string): string {
    const manifestPath = join(cwd, "epsylon.yaml");
    writeFileSync(manifestPath, edit(readFileSync(manifestPath, "utf8")), "utf8");
    return manifestPath;
  }

  async function migrated(): Promise<string> {
    const cwd = copyFixture("next-postgres-vercel-minimal");
    await run("init", "--cwd", cwd);
    editManifest(cwd, (text) =>
      `# kept comment\n${text}`
        .replace("applicationUuid: null", "applicationUuid: abc123def456")
        .replace("region: null", "region: FR # Paris")
        .replace(
          "    - name: POSTGRES_URL\n      required: false\n",
          "    - name: LEGACY_TOKEN\n      required: false\n      secret: true\n    - name: POSTGRES_URL\n      required: true\n",
        )
        .replace("    rewrites: []\n", ""),
    );
    return cwd;
  }

  it("adds new detection and keeps target, compliance, edits and comments", async () => {
    const cwd = await migrated();
    writeFileSync(
      join(cwd, "vercel.json"),
      JSON.stringify({
        crons: [{ path: "/api/cron", schedule: "0 5 * * *" }],
        redirects: [{ source: "/old", destination: "/new" }],
      }),
      "utf8",
    );

    const { stdout, stderr, exitCode } = await run("init", "--update", "--cwd", cwd);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("Updated");
    expect(stdout).toContain("+ /vercel/crons /api/cron");
    expect(stdout).toContain("+ /environment/variables CRON_SECRET");
    expect(stderr).toContain("LEGACY_TOKEN is no longer detected");

    const text = readFileSync(join(cwd, "epsylon.yaml"), "utf8");
    expect(text).toContain("# kept comment");
    expect(text).toContain("# Paris");
    expect(text).not.toContain("rewrites");
    const manifest = readManifestFile(join(cwd, "epsylon.yaml"));
    expect(coolifyBlock(manifest).applicationUuid).toBe("abc123def456");
    expect(manifest.compliance.hosting.region).toBe("FR");
    expect(manifest.vercel.crons).toEqual([{ path: "/api/cron", schedule: "0 5 * * *" }]);
    const variables = Object.fromEntries(manifest.environment.variables.map((v) => [v.name, v]));
    expect(variables.LEGACY_TOKEN).toEqual({ name: "LEGACY_TOKEN", required: false, secret: true });
    expect(variables.POSTGRES_URL?.required).toBe(true);
    expect(variables.CRON_SECRET).toEqual({ name: "CRON_SECRET", required: false, secret: true });

    const again = await run("init", "--update", "--cwd", cwd);
    expect(again.stdout).toContain("is up to date");
  });

  it("keeps a Dokploy target (ADR-0012)", async () => {
    const cwd = copyFixture("next-postgres-vercel-minimal");
    await run("init", "--target", "dokploy", "--cwd", cwd);
    const path = join(cwd, "epsylon.yaml");
    writeFileSync(
      path,
      readFileSync(path, "utf8")
        .replace("composeId: null", 'composeId: "12e5"\n    serverId: "12e6" # deployment server')
        .replace("nextVersion: 15.1.0", "nextVersion: 14.0.0"),
    );
    const updated = await run("init", "--update", "--cwd", cwd);
    expect(updated.stdout).toContain("~ /stack/nextVersion 14.0.0 -> 15.1.0");
    expect(readManifestFile(path).target).toEqual({
      dokploy: { apiUrl: null, composeId: "12e5", serverId: "12e6" },
    });
    expect(readFileSync(path, "utf8")).toContain('serverId: "12e6" # deployment server');
  });

  it("removes a cron gone from vercel.json and reports it", async () => {
    const cwd = await migrated();
    writeFileSync(
      join(cwd, "vercel.json"),
      JSON.stringify({ crons: [{ path: "/api/cron", schedule: "0 5 * * *" }] }),
      "utf8",
    );
    await run("init", "--update", "--cwd", cwd);
    writeFileSync(join(cwd, "vercel.json"), JSON.stringify({ crons: [] }), "utf8");

    const { stdout } = await run("init", "--update", "--cwd", cwd);
    expect(stdout).toContain("- /vercel/crons /api/cron");
    expect(readManifestFile(join(cwd, "epsylon.yaml")).vercel.crons).toEqual([]);
  });

  it("keeps crons and routing when vercel.json is gone", async () => {
    const cwd = await migrated();
    writeFileSync(
      join(cwd, "vercel.json"),
      JSON.stringify({ crons: [{ path: "/api/cron", schedule: "0 5 * * *" }] }),
      "utf8",
    );
    await run("init", "--update", "--cwd", cwd);
    rmSync(join(cwd, "vercel.json"));

    const { stderr, exitCode } = await run("init", "--update", "--cwd", cwd);
    expect(exitCode).toBe(0);
    expect(stderr).toContain("vercel.json is missing");
    expect(stderr).not.toContain("CRON_SECRET is no longer detected");
    expect(readManifestFile(join(cwd, "epsylon.yaml")).vercel.crons).toHaveLength(1);
  });

  it("does not erase a value detection cannot find", async () => {
    const cwd = await migrated();
    editManifest(cwd, (text) => text.replace("packageManager: pnpm", "packageManager: yarn"));
    rmSync(join(cwd, "pnpm-lock.yaml"));
    const packageJson = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
    delete packageJson.packageManager;
    writeFileSync(join(cwd, "package.json"), JSON.stringify(packageJson), "utf8");

    await run("init", "--update", "--cwd", cwd);
    expect(readManifestFile(join(cwd, "epsylon.yaml")).stack.packageManager).toBe("yarn");
  });

  it("follows the versions of the repository, and keeps a choice it allows (#193)", async () => {
    const cwd = await migrated();
    const path = join(cwd, "epsylon.yaml");
    const setPackageJson = (fields: Record<string, unknown>) => {
      const current = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
      writeFileSync(join(cwd, "package.json"), JSON.stringify({ ...current, ...fields }), "utf8");
    };

    setPackageJson({ packageManager: "pnpm@10.33.0", engines: { node: ">=24" } });
    writeFileSync(join(cwd, "pnpm-workspace.yaml"), "packages: []\n", "utf8");
    const followed = await run("init", "--update", "--cwd", cwd);
    expect(followed.stdout).toContain("~ /stack/packageManagerVersion 9.15.0 -> 10.33.0");
    expect(followed.stdout).toContain("+ /stack/nodeVersion 24");
    expect(followed.stdout).toContain("+ /stack/installFiles pnpm-workspace.yaml");
    expect(readFileSync(path, "utf8")).toContain("# kept comment");

    // Without packageManager, the lockfile only suggests a version: 9 reads it too.
    setPackageJson({ packageManager: undefined });
    editManifest(cwd, (text) =>
      text
        .replace("packageManagerVersion: 10.33.0", 'packageManagerVersion: "9"')
        .replace('nodeVersion: "24"', 'nodeVersion: "26"')
        .replace("    - pnpm-workspace.yaml\n", "    - pnpm-workspace.yaml\n    - lib\n"),
    );
    const kept = await run("init", "--update", "--cwd", cwd);
    expect(kept.stdout).toContain("is up to date");
    expect(readManifestFile(path).stack).toMatchObject({
      packageManagerVersion: "9",
      nodeVersion: "26",
      installFiles: ["pnpm-workspace.yaml", "lib"],
    });

    rmSync(join(cwd, "pnpm-workspace.yaml"));
    rmSync(join(cwd, "lib"), { recursive: true });
    const removed = await run("init", "--update", "--cwd", cwd);
    expect(removed.stdout).toContain("- /stack/installFiles pnpm-workspace.yaml");
    expect(readManifestFile(path).stack).not.toHaveProperty("installFiles");
  });

  it("drops the version of another package manager, and warns about two lockfiles", async () => {
    const cwd = await migrated();
    const packageJson = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
    delete packageJson.packageManager;
    writeFileSync(join(cwd, "package.json"), JSON.stringify(packageJson), "utf8");
    rmSync(join(cwd, "pnpm-lock.yaml"));
    writeFileSync(join(cwd, "package-lock.json"), "{}", "utf8");
    writeFileSync(join(cwd, "bun.lock"), "{}", "utf8");

    const { stdout, stderr } = await run("init", "--update", "--cwd", cwd);
    expect(stdout).toContain("~ /stack/packageManager pnpm -> npm");
    expect(stdout).toContain("- /stack/packageManagerVersion 9.15.0");
    expect(stderr).toContain("package-lock.json is used (npm), not bun.lock.");
    expect(readManifestFile(join(cwd, "epsylon.yaml")).stack).not.toHaveProperty(
      "packageManagerVersion",
    );

    const forced = await run("init", "--force", "--json", "--cwd", cwd);
    expect(JSON.parse(forced.stdout).data.warnings).toEqual([
      expect.stringContaining("package-lock.json is used (npm), not bun.lock."),
    ]);
  });

  it("--dry-run prints the changes as JSON and writes nothing", async () => {
    const cwd = await migrated();
    writeFileSync(
      join(cwd, "vercel.json"),
      JSON.stringify({ crons: [{ path: "/api/cron", schedule: "0 5 * * *" }] }),
      "utf8",
    );
    const before = readFileSync(join(cwd, "epsylon.yaml"), "utf8");

    const { stdout, exitCode } = await run("init", "--update", "--dry-run", "--json", "--cwd", cwd);
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      command: "init",
      status: "success",
      data: {
        updated: false,
        dryRun: true,
        changes: expect.arrayContaining([
          { path: "/vercel/crons", action: "added", item: "/api/cron" },
          { path: "/environment/variables", action: "added", item: "CRON_SECRET" },
        ]),
        kept: [{ path: "/environment/variables", item: "LEGACY_TOKEN" }],
      },
    });
    expect(readFileSync(join(cwd, "epsylon.yaml"), "utf8")).toBe(before);
  });

  it("refuses without a manifest, with --force, and --dry-run alone", async () => {
    const cwd = copyFixture("next-postgres-vercel-minimal");
    const missing = await run("init", "--update", "--json", "--cwd", cwd);
    expect(missing.exitCode).toBe(1);
    expect(JSON.parse(missing.stdout)).toMatchObject({ errors: [{ code: "MANIFEST_MISSING" }] });
    expect(existsSync(join(cwd, "epsylon.yaml"))).toBe(false);

    const both = await run("init", "--update", "--force", "--cwd", cwd);
    expect(both.exitCode).toBe(1);
    expect(both.stderr).toContain("cannot be used together");

    const dryRun = await run("init", "--dry-run", "--cwd", cwd);
    expect(dryRun.exitCode).toBe(1);
    expect(dryRun.stderr).toContain("--update");
    expect(existsSync(join(cwd, "epsylon.yaml"))).toBe(false);
  });

  it("leaves an invalid manifest untouched", async () => {
    const cwd = copyFixture("next-postgres-vercel-minimal");
    writeFileSync(join(cwd, "epsylon.yaml"), "tampered: true\n", "utf8");
    const { exitCode, stderr } = await run("init", "--update", "--cwd", cwd);
    expect(exitCode).toBe(1);
    expect(stderr).not.toBe("");
    expect(readFileSync(join(cwd, "epsylon.yaml"), "utf8")).toBe("tampered: true\n");
  });

  it("keeps databaseUuid and the backup block (ADR-0011)", async () => {
    const cwd = await migrated();
    editManifest(cwd, (text) =>
      text.replace(
        "applicationUuid: abc123def456",
        "applicationUuid: abc123def456\n    databaseUuid: db123def456\n    backup:\n      storage: scw-fr\n      schedule: 0 3 * * *\n      retentionDays: 30",
      ),
    );
    writeFileSync(
      join(cwd, "vercel.json"),
      JSON.stringify({ crons: [{ path: "/api/cron", schedule: "0 5 * * *" }] }),
      "utf8",
    );
    const { exitCode } = await run("init", "--update", "--cwd", cwd);
    expect(exitCode).toBe(0);
    const coolify = coolifyBlock(readManifestFile(join(cwd, "epsylon.yaml")));
    expect(coolify.databaseUuid).toBe("db123def456");
    expect(coolify.backup).toEqual({ storage: "scw-fr", schedule: "0 3 * * *", retentionDays: 30 });
  });

  it("points to --update when the manifest exists", async () => {
    const cwd = copyFixture("next-postgres-vercel-minimal");
    await run("init", "--cwd", cwd);
    const { stderr } = await run("init", "--cwd", cwd);
    expect(stderr).toContain("--update");
  });
});

function copyFixture(name: string): string {
  const dest = mkdtempSync(join(tmpdir(), "epsylon-init-"));
  cpSync(join(fixtures, name), dest, { recursive: true });
  return dest;
}
