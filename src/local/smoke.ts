import { setTimeout as sleep } from "node:timers/promises";
import { matchesStatus, type ProbeSettings } from "../commands/probe.js";
import { POSTGRES_DB, POSTGRES_USER } from "../generators/docker.js";
import { applicationVariables, isPostgresUrl } from "../manifest/environment.js";
import { postgresImage, postgresMajor } from "../manifest/postgres.js";
import { connectionValues, generateDatabasePassword } from "../targets/postgres.js";
import { BuildError, type Docker } from "./docker.js";
import type { LocalPlan } from "./plan.js";

const probeScript = `
  fetch("http://127.0.0.1:3000" + process.argv[1], {
    redirect: "manual", signal: AbortSignal.timeout(10000)
  }).then(response => {
    console.log(response.status);
    response.body?.cancel();
  }).catch(() => process.exit(1));`;

const environment = (vars: Record<string, string>) =>
  Object.keys(vars).flatMap((name) => ["--env", name]);

export type Stage = "plan" | "docker" | "build" | "database" | "migration" | "startup" | "probe";

export async function smokeTest(
  docker: Docker,
  plan: LocalPlan,
  image: string,
  settings: ProbeSettings,
  signal: AbortSignal,
  stage: (value: Stage) => void,
) {
  const { manifest } = plan;
  const connection: Record<string, string> = {};
  let network = "none";
  const run = (suffix: string) => [
    "run",
    "--detach",
    "--name",
    docker.own("container", suffix),
    "--label",
    docker.label,
    "--network",
    network,
  ];
  const isolated = ["--cap-drop=ALL", "--security-opt=no-new-privileges"];
  const running = async (name: string) => {
    const state = await docker.call([
      "container",
      "inspect",
      "--format",
      "{{.State.Running}}",
      name,
    ]);
    return state.ok && state.out === "true";
  };
  if (manifest.database.postgres.detected) {
    stage("database");
    network = docker.own("network", "net");
    const bridge = await docker.call([
      "network",
      "create",
      "--internal",
      "--opt",
      "com.docker.network.bridge.gateway_mode_ipv4=isolated",
      "--label",
      docker.label,
      network,
    ]);
    if (!bridge.ok)
      throw new BuildError(
        "DATABASE_FAILED",
        "Cannot create the isolated PostgreSQL network. Check Docker bridge support.",
      );
    const major = postgresMajor(manifest);
    const vars = { POSTGRES_USER, POSTGRES_DB, POSTGRES_PASSWORD: generateDatabasePassword() };
    const dir = major >= 18 ? "/var/lib/postgresql" : "/var/lib/postgresql/data";
    const db = await docker.call(
      [
        ...run("postgres"),
        "--network-alias",
        "database",
        "--tmpfs",
        `${dir}:rw,size=536870912`,
        ...environment(vars),
        postgresImage(major),
      ],
      vars,
    );
    if (!db.ok)
      throw new BuildError(
        "DATABASE_FAILED",
        "Cannot start temporary PostgreSQL. Check the planned image and available memory.",
      );
    while (
      !(
        await docker.call([
          "exec",
          db.out,
          "pg_isready",
          "-h",
          "127.0.0.1",
          "-U",
          POSTGRES_USER,
          "-d",
          POSTGRES_DB,
        ])
      ).ok
    ) {
      if (!(await running(db.out)))
        throw new BuildError(
          "DATABASE_FAILED",
          "Temporary PostgreSQL exited before accepting connections.",
        );
      await sleep(500, undefined, { signal });
    }
    const managed = connectionValues(manifest, "database", vars.POSTGRES_PASSWORD);
    const url = managed.get("DATABASE_URL");
    if (url)
      for (const { name } of applicationVariables(manifest))
        if (isPostgresUrl(name)) managed.set(name, url);
    Object.assign(connection, Object.fromEntries(managed));

    if (manifest.database.migrations) {
      stage("migration");
      const migrator = await docker.build(plan, "migrator");
      const urls = Object.fromEntries([...managed].filter(([name]) => isPostgresUrl(name)));
      const inputs = { ...urls, EPSYLON_MIGRATION_RUN: docker.project };
      // Use only the reviewed CMD from the generated stage, with no web secrets.
      const job = await docker.call(
        [...run("migrate"), ...isolated, ...environment(inputs), migrator.id],
        inputs,
      );
      const exit = job.ok ? await docker.call(["wait", job.out]) : null;
      if (!exit?.ok || exit.out !== "0")
        throw new BuildError(
          "MIGRATION_FAILED",
          "Migration failed on empty PostgreSQL. Check the reviewed command and SQL history. The app was not started.",
        );
    }
  }

  stage("startup");
  const runtime = { ...plan.runtime, ...connection };
  const app = await docker.call(
    [...run("app"), ...isolated, ...environment(runtime), image],
    runtime,
  );
  if (!app.ok)
    throw new BuildError(
      "STARTUP_FAILED",
      "Cannot start the standalone image. Check the generated runner and runtime inputs.",
    );
  let status: number | null = null;
  for (let attempt = 1; attempt <= 12; attempt++) {
    if (!(await running(app.out)))
      throw new BuildError(
        "STARTUP_FAILED",
        "Application exited before readiness. Check the standalone server and runtime configuration.",
      );
    stage("probe");
    const response = await docker.call(["exec", app.out, "node", "-e", probeScript, settings.path]);
    if (response.ok && /^[1-5]\d\d$/.test(response.out)) {
      status = Number(response.out);
      if (matchesStatus(settings, status)) return status;
    }
    if (attempt < 12) await sleep(1000, undefined, { signal });
  }
  throw new BuildError(
    "PROBE_FAILED",
    `GET ${settings.path} ${status === null ? "did not respond" : `returned HTTP ${status}`}. Check the route and expected status.`,
  );
}
