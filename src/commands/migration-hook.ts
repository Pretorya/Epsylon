import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { checkDbAdvice, conditionalDrizzle } from "../detectors/conditional-migrations.js";
import { migrationHistory } from "../detectors/migration-history.js";
import { editScripts, splitHook } from "../detectors/migration-hooks.js";
import {
  migrationRisks,
  migrationTools,
  remainingMigrationRisks,
} from "../detectors/migrations.js";
import { dependencyVersion, parsePackageJson } from "../detectors/stack.js";
import { MANIFEST_FILENAME, parseManifestYaml } from "../manifest/document.js";
import { applicationVariables } from "../manifest/environment.js";
import { conditionalJob, isConditionalJob } from "../manifest/postgres.js";
import { manifestInsertion } from "./manifest-insertion.js";

const file = "package.json";
function manual(reason: string) {
  return { kind: "manual" as const, file, reason };
}

export function proposeMigrationHook(
  cwd: string,
  root: string,
  source: string,
  inputs: string[],
  read: (path: string) => string | undefined,
) {
  const risks = migrationRisks(cwd);
  if (!risks.length) return { kind: "unchanged" as const, file };
  const push = risks.find((r) => r.operation === "schema-push");
  if (push) return manual(`${push.path}. ${push.action}`);
  const risk = risks[0];
  function readLocal(path: string) {
    let dir = cwd;
    for (const part of path.split("/").slice(0, -1)) {
      dir = join(dir, part);
      if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
    }
    return read(join(cwd, path));
  }
  if (root === cwd && risks.length === 1 && risk?.kind === "conditional") {
    if (risk.path === "package.json scripts.build -> scripts.check:db -> scripts/check-db.js") {
      const advice = checkDbAdvice(cwd, readLocal);
      if (advice) return manual(`${risk.path}. ${advice}`);
    }
    if (risk.path === "package.json scripts.build -> lib/db/migrate.ts") {
      const trace = conditionalDrizzle(cwd, readLocal);
      if (!trace)
        return manual(
          `${risk.path}. Verify the conditional wrapper, exit codes and Drizzle SQL history manually. Unknown side effects or missing history prevent a split.`,
        );
      const text = read(join(cwd, MANIFEST_FILENAME));
      if (!text) return manual(`${trace} Run epsylon init before separating the hook.`);
      const manifest = parseManifestYaml(text);
      const db = manifest.database;
      const pkg = parsePackageJson(source);
      const changes = new Map([["build", "next build"]]);
      if (
        manifest.project.root !== "." ||
        !db.postgres.detected ||
        !db.postgres.hints.envVarNames.includes("POSTGRES_URL") ||
        !["tsx", "postgres", "dotenv", "drizzle-orm"].every((name) =>
          dependencyVersion(pkg, name),
        ) ||
        (db.migrations !== undefined && !isConditionalJob(db.migrations)) ||
        remainingMigrationRisks(cwd, changes).length
      )
        return manual(
          `${trace} Review dependencies, managed connection, existing job and remaining hooks manually. Disabled or different jobs are preserved.`,
        );
      const change = editScripts(source, changes);
      if (db.migrations === undefined) {
        db.migrations = conditionalJob;
        return manifestInsertion(
          cwd,
          inputs,
          text,
          manifest,
          ["database"],
          `migrations: ${JSON.stringify(conditionalJob)}`,
          `${trace} Step 1 saves the job only. Step 2 requires separate approval for package.json. Until then plan remains blocked.\n${change.diff}`,
        );
      }
      return scriptEdit(
        cwd,
        inputs,
        change,
        `${trace} The matching job is saved. Remove only the tsx invocation from scripts.build.`,
      );
    }
  }
  const hook = /^package\.json scripts\.(build|postinstall)(?: -> scripts\.[\w:.-]+)*$/.exec(
    risk?.path ?? "",
  )?.[1];
  if (
    root !== cwd ||
    risks.length !== 1 ||
    risk?.kind !== "direct" ||
    (hook !== "build" && hook !== "postinstall")
  )
    return manual(
      `${risks.map((r) => r.path).join(", ")}. Review conditional, unresolved, shared or multiple hooks manually. Require a single unconditional migration before web deployment. Never promote a push or reset.`,
    );
  const text = read(join(cwd, MANIFEST_FILENAME));
  if (!text)
    return manual("Run epsylon init and review database.migrations before separating the hook.");
  const manifest = parseManifestYaml(text);
  const tool = manifest.database.migrations;
  const pkg = parsePackageJson(source);
  const tools = migrationTools(cwd);
  if (
    (tool !== "prisma" && tool !== "drizzle") ||
    manifest.project.root !== "." ||
    (tool === "prisma" && Object.hasOwn(pkg, "prisma")) ||
    tools.length !== 1 ||
    tools[0] !== tool ||
    !dependencyVersion(pkg, tool === "prisma" ? "prisma" : "drizzle-kit")
  )
    return manual(
      "Check the installed CLI and the dedicated Postgres job in database.migrations. Disabled, custom, ambiguous or different migration choices require manual review. Never promote a push or reset.",
    );
  const aliases = [
    ...manifest.database.postgres.hints.envVarNames,
    ...applicationVariables(manifest).map((v) => v.name),
  ];
  const history = migrationHistory(cwd, tool, aliases, readLocal);
  if (!history)
    return manual(
      "Verify the Postgres configuration, connection aliases and existing SQL history. Do not invent a baseline or remove a hook without an equivalent job.",
    );
  const split = splitHook(cwd, hook, history.customClient);
  if (!split || split.tool !== tool || remainingMigrationRisks(cwd, split.changes).length)
    return manual(
      "Review delegated scripts and preserve all checks, generation and build steps. Never promote a push or reset. Only a single unconditional migration can move.",
    );
  const change = editScripts(source, split.changes);
  const path = split.path.map((s) => `scripts.${s}`).join(" -> ");
  const install = split.changes.get("postinstall");
  const kept = install ? ` Postinstall keeps ${install}.` : "";
  const reason = `Move ${split.command} from ${path} to the existing database.migrations: ${tool} job (${split.job}, ${history.count} SQL ${history.count === 1 ? "file" : "files"} in ${history.dir}).${kept} Build runs ${split.build.join(" && ")}. Verify the job's runtime database URL before deployment. A failed job blocks the web rollout.`;
  return scriptEdit(cwd, inputs, change, reason);
}

function scriptEdit(
  cwd: string,
  inputs: string[],
  change: ReturnType<typeof editScripts>,
  reason: string,
) {
  const mode = lstatSync(join(cwd, file)).mode & 0o777;
  const id = createHash("sha256")
    .update(JSON.stringify(["fix/migrations/v1", cwd, inputs, mode, change, reason]))
    .digest("hex");
  return { kind: "edit" as const, file, mode, reason, id, ...change };
}
