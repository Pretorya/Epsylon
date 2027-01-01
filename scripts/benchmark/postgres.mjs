import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { eligible, migrationSkipped } from "./report.mjs";

export const postgresImage = "mirror.gcr.io/library/postgres:18-alpine";

// A change of pin, migration path, SQL or job requires a new review.
// No package seed scripts. The CLI's ordinary migration checks still apply.
const profiles = {
  "vercel/chatbot": {
    job: "drizzle",
    sha: "a8989b522fa3672a2ae52f053105e40993b36ca1",
    history: "lib/db/migrations",
    count: 1,
    digest: "c031e945f3b192f1ae23f79d0208522f56521acf0287d66e168cfb2bf9e5dbe5",
    url: "POSTGRES_URL",
    path: "/api/auth/epsylon-benchmark",
    status: 200,
    root: 307,
    offline: 307,
    redirect: "/api/auth/guest",
    table: "User",
  },
  "ixartz/Next-js-Boilerplate": {
    job: "drizzle",
    sha: "bdb82ed7a8527830f67c11cd9964d57386f30d97",
    history: "migrations",
    count: 1,
    digest: "b92bd7d2167a49a678f274f83412d621a1d2fddd67ddafdc73ffdb2443e23c33",
    url: "DATABASE_URL",
    path: "/counter",
    status: 200,
    root: 200,
    table: "counter",
    offline: 200,
  },
  "umami-software/umami": {
    job: "prisma",
    sha: "71b7be542490e6b7b342e4cf6873af592fbc1833",
    history: "prisma/migrations",
    count: 27,
    digest: "db1733064940304228808b7f209dcebbc3833f1cb3ec4a7bc4c638df09b352c9",
    url: "DATABASE_URL",
    path: "/api/share/epsylon-missing",
    status: 404,
    table: "share",
    root: 200,
  },
  "lukevella/rallly": {
    job: "workspace",
    cwd: "apps/web",
    sha: "969fc6ecdbf21f27697ca29260a8a8f0ebbfd07f",
    history: "packages/database/prisma/migrations",
    count: 186,
    digest: "658c5556b479beff4a4055cc458ba472352beb23240aa7d1a1c038f342cf0ed5",
    url: "DATABASE_URL",
    path: "/login",
    status: 200,
    table: "instance_licenses",
    root: 200,
    redirect: "/login",
  },
  "spliit-app/spliit": {
    job: "prisma",
    sha: "f293974bb3f0da063c1ced76a4abeb48eddee1e3",
    history: "prisma/migrations",
    count: 28,
    digest: "36f895489501c081b709ab9a94e6ed93822e072a401ec32813700a11389c8c71",
    url: "POSTGRES_PRISMA_URL",
    path: "/api/health/readiness",
    status: 200,
    root: 200,
  },
  "nextjs/saas-starter": {
    job: "drizzle",
    sha: "6e33e58b1e553a41fe22e6b941a7229a002de361",
    history: "lib/db/migrations",
    count: 1,
    digest: "a3d78a80e59c308912432e67817ce5f94cbc3055f5f5d7bb6563b4a9c3ded9aa",
    url: "POSTGRES_URL",
    path: "/api/epsylon-benchmark",
    status: 200,
    root: 200,
    table: "users",
  },
};

// Retain the review boundary when rescoring archived 0.8 measurements.
export function review08(app) {
  if (
    ["vercel/chatbot", "ixartz/Next-js-Boilerplate", "mickasmt/next-saas-stripe-starter"].includes(
      app.repo,
    )
  )
    return { blocked: "unreviewed-pin-or-job" };
  return review(app);
}

export function expectedRoots(profile) {
  return profile.redirect && profile.root === 200 ? [200, 307] : [profile.root];
}

export function offlineMatches(profile, control) {
  return (
    Number.isInteger(control?.startup) &&
    control.startup >= 100 &&
    control.startup <= 599 &&
    (profile.offline === undefined || control.startup === profile.offline) &&
    (profile.redirect !== "/api/auth/guest" || control.guestRedirect === true)
  );
}

export function review(app, root) {
  if (app.repo === "mickasmt/next-saas-stripe-starter")
    return { blocked: "unsupported-neon-websocket", externalDependency: "Neon WebSocket" };
  if (app.migration === "blocked") return { blocked: "unsafe-db-push" };
  if (app.repo === "shadcn-ui/taxonomy") return { blocked: "unsupported-mysql" };
  if (
    app.repo === "prisma/nextjs-prisma-postgres-demo" &&
    app.sha === "46c82a2d42053ca6d65608263bd3f9b6a06b9f3b"
  )
    return { blocked: "missing-migration-history", externalDependency: "Prisma Accelerate" };
  if (!app.migration) return { blocked: "missing-migration-history" };
  const profile = profiles[app.repo];
  if (
    !profile ||
    profile.sha !== app.sha ||
    profile.job !== app.migration ||
    profile.cwd !== app.root
  )
    return { blocked: "unreviewed-pin-or-job" };
  if (root) {
    const folder = join(root, profile.history);
    const hash = createHash("sha256");
    let files;
    try {
      files = readdirSync(folder, { recursive: true })
        .filter((f) => f.endsWith(".sql"))
        .sort();
      for (const path of files)
        hash
          .update(path)
          .update("\0")
          .update(readFileSync(join(folder, path)))
          .update("\0");
    } catch {
      return { blocked: "missing-migration-history" };
    }
    if (!files.length) return { blocked: "missing-migration-history" };
    if (files.length !== profile.count || hash.digest("hex") !== profile.digest)
      return { blocked: "unreviewed-sql" };
  }
  return profile;
}

export function markers(log) {
  return [
    ...new Set(
      log.match(
        /APP_SECRET must be set|PrismaClient(?:Initialization|KnownRequest|UnknownRequest|Validation)Error|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ZodError|TypeError|P[123]\d{3}|ERR_PNPM_(?:RECURSIVE_EXEC_FIRST_FAIL|NO_IMPORTER_MANIFEST_FOUND)/g,
      ) ?? [],
    ),
  ];
}

const isolated = [
  "--pull=never",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  "--pids-limit=256",
  "--memory=1g",
];
const waitForDatabase =
  "for i in $(seq 1 30); do pg_isready -h 127.0.0.1 -U postgres >/dev/null && exit 0; sleep 1; done; exit 1";

// Return only bounded status codes and predicate results. Never transmit bodies,
// Location headers, connection strings or server logs to the report.
async function probe({ path, status, redirect }) {
  async function get(path) {
    return fetch(`http://127.0.0.1:3000${path}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
    });
  }
  let home;
  for (let i = 0; i < 30 && !home; i++) {
    try {
      home = await get("/");
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  if (!home) process.exit(1);
  const location = home.headers.get("location");
  const streamed =
    redirect &&
    home.status === 200 &&
    (await home.text()).includes(`NEXT_REDIRECT;replace;${redirect};307;`);
  const redirectOK = redirect
    ? streamed ||
      (home.status === 307 && !!location && new URL(location, home.url).pathname === redirect)
    : !location;
  // Exercise the existing ixartz write path, then require a fresh read of that value.
  if (path === "/counter") {
    const put = await fetch("http://127.0.0.1:3000/api/counter", {
      method: "PUT",
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ increment: 3 }),
    });
    if (put.status !== 200 || (await put.json()).count !== 3) process.exit(1);
  }
  const response = await get(path);
  const counter = path === "/counter";
  const json = counter ? null : await response.json().catch(() => null);
  const valid = path.startsWith("/api/share/")
    ? json?.error?.code === "not-found"
    : path === "/api/health/readiness"
      ? json?.services?.database?.status === "healthy"
      : path.endsWith("/epsylon-benchmark")
        ? json?.ok === true
        : counter
          ? response.headers.get("content-type")?.includes("text/html") &&
            (await response.text()).includes(">Count: 3<")
          : response.headers.get("content-type")?.includes("text/html");
  console.log(
    JSON.stringify([
      home.status,
      !!redirectOK,
      response.status,
      response.status === status && !!valid,
    ]),
  );
}

export function postgresRun({ app, root, result, tag, values, run, env }) {
  const profile = review(app, root);
  if (profile.blocked) return profile;
  if (!offlineMatches(profile, result)) return { blocked: "offline-control" };
  if (!eligible(app, result) || result.mode !== "configured")
    return { blocked: "unreviewed-migration-or-build" };
  const network = `${tag}-net`,
    pg = `${tag}-pg`,
    worker = `${tag}-job`,
    web = `${tag}-web`;
  const record = {
    image: postgresImage,
    ready: false,
    migrations: null,
    expectedMigrations: profile.count,
    expectedRoot: expectedRoots(profile),
    expectedRedirect: profile.redirect ?? null,
    path: profile.path,
    expectedStatus: profile.status,
    operation: profile.table ?? "readiness",
    root: null,
    redirectOK: null,
    status: null,
    data: null,
    errors: [],
    cleanup: false,
    verified: false,
  };
  const secret = randomBytes(24).toString("hex");
  const url = `postgresql://bench:${secret}@database:5432/bench`;
  function docker(args, options = {}) {
    try {
      return run("docker", args, { timeout: 30000, ...options });
    } catch {
      // A spawn or buffer error must not prevent the remaining cleanup attempts.
      return { status: 1, stdout: "", stderr: "" };
    }
  }
  let stage = "network";
  function check(args, options) {
    const step = docker(args, options);
    if (step.status !== 0) {
      record.errors = step.status === 124 ? ["timeout"] : markers(step.stdout + step.stderr);
      throw Error();
    }
    return stage === "migration" && args[0] === "run"
      ? step.stdout + step.stderr
      : step.stdout.trim();
  }
  function sql(input) {
    return check(
      [
        "exec",
        "-i",
        pg,
        "psql",
        "-X",
        "-qAt",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        "postgres",
        "-d",
        "bench",
      ],
      { input },
    );
  }
  function launch(name, image, variables, background) {
    return check(
      [
        "run",
        ...(background ? ["-d"] : []),
        "--name",
        name,
        "--network",
        network,
        ...isolated,
        ...Object.keys(variables).flatMap((key) => ["-e", key]),
        image,
      ],
      { env: { ...env, ...variables }, timeout: background ? 30000 : 180000 },
    );
  }
  try {
    check([
      "network",
      "create",
      "--internal",
      "--opt",
      "com.docker.network.bridge.gateway_mode_ipv4=isolated",
      network,
    ]);
    stage = "database";
    check(
      [
        "run",
        "-d",
        "--name",
        pg,
        "--network",
        network,
        "--network-alias",
        "database",
        "--pull=never",
        "--memory=1g",
        "--pids-limit=256",
        "--security-opt=no-new-privileges",
        "--tmpfs",
        "/var/lib/postgresql:rw,size=536870912",
        "-e",
        "POSTGRES_PASSWORD",
        "-e",
        "POSTGRES_DB=bench",
        postgresImage,
        "-c",
        "shared_preload_libraries=pg_stat_statements",
      ],
      { env: { ...env, POSTGRES_PASSWORD: randomBytes(24).toString("hex") } },
    );
    check(["exec", pg, "sh", "-c", waitForDatabase], { timeout: 40000 });
    sql(
      `CREATE ROLE bench LOGIN PASSWORD '${secret}'; ALTER DATABASE bench OWNER TO bench; CREATE EXTENSION pg_stat_statements;`,
    );
    record.ready = true;
    stage = "migration";
    const db = { [profile.url]: url };
    if (app.repo === "spliit-app/spliit") db.POSTGRES_URL_NON_POOLING = url;
    if (result.conditional) {
      // Exercise the wrapper directly. Deployment Compose refuses an empty URL.
      const skip = launch(worker, `${tag}-migrate`, {}, false);
      if (!migrationSkipped(skip)) throw Error();
      check(["rm", "-v", worker]);
      record.skippedWithoutUrl = true;
      // The unprivileged user cannot create the migration schema in this control.
      sql("REVOKE CREATE ON DATABASE bench FROM PUBLIC; ALTER DATABASE bench OWNER TO postgres;");
      try {
        launch(worker, `${tag}-migrate`, { [profile.url]: url }, false);
      } catch {
        if (
          check(["inspect", "-f", "{{.State.ExitCode}}", worker]) === "1" &&
          sql("SELECT to_regclass('drizzle.__drizzle_migrations') IS NULL;") === "t"
        )
          record.failedWithoutPermission = true;
      }
      if (!record.failedWithoutPermission) throw Error();
      record.errors = [];
      check(["rm", "-v", worker]);
      sql("ALTER DATABASE bench OWNER TO bench;");
    }
    const migration = launch(worker, `${tag}-migrate`, db, false);
    if (migrationSkipped(migration)) throw Error();
    const count = sql(
      app.migration === "drizzle"
        ? "SELECT count(*) FROM drizzle.__drizzle_migrations;"
        : "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;",
    );
    record.migrations = /^\d+$/.test(count) ? Number(count) : null;
    if (record.migrations !== profile.count) throw Error();
    if (result.conditional) {
      const expected = createHash("sha256")
        .update(readFileSync(join(root, profile.history, "0000_initial.sql")))
        .digest("hex");
      if (
        sql("SELECT hash || ':' || created_at FROM drizzle.__drizzle_migrations;") !==
        `${expected}:1710000000000`
      )
        throw Error();
      record.exactHistory = true;
    }
    sql("SELECT pg_stat_statements_reset();");
    stage = "startup";
    launch(web, tag, { ...values, ...db }, true);
    stage = "http";
    const raw = check(
      [
        "exec",
        web,
        "node",
        "--input-type=module",
        "-e",
        `await (${probe.toString()})(${JSON.stringify(profile)})`,
      ],
      { timeout: 60000 },
    );
    const [home, redirectOK, status, valid] = JSON.parse(raw);
    if (![home, status].every((n) => Number.isInteger(n) && n >= 100 && n <= 599)) throw Error();
    record.root = home;
    record.status = status;
    record.redirectOK = redirectOK === true;
    stage = "data";
    const predicate = profile.table
      ? `query ~* '(^|[[:space:]])from[[:space:]]+("public"\\.)?"${profile.table}"'`
      : `query LIKE 'SELECT $1%'`;
    const read = sql(
      `SELECT EXISTS(SELECT 1 FROM pg_stat_statements WHERE userid='bench'::regrole AND calls>0 AND query ILIKE 'SELECT%' AND ${predicate});`,
    );
    record.data = status === profile.status && valid === true && read === "t";
    if (!record.expectedRoot.includes(home) || !record.redirectOK) record.failed = "root";
    else if (!record.data) record.failed = "data";
  } catch {
    record.failed = stage;
    if (["http", "startup"].includes(stage)) {
      const logs = docker(["logs", "--tail", "100", web]);
      record.errors = [...new Set([...record.errors, ...markers(logs.stdout + logs.stderr)])];
    }
  } finally {
    const removed = [web, worker, pg].map((name) =>
      docker(["rm", "-fv", name], { timeout: 15000 }),
    );
    removed.push(docker(["network", "rm", network], { timeout: 15000 }));
    record.cleanup = removed.every(
      (r) => r.status === 0 || /No such (container|network)|network .* not found/i.test(r.stderr),
    );
  }
  record.verified = !record.failed && record.cleanup && record.data === true;
  return record;
}
