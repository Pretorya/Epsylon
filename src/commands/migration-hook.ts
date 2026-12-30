import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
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
  const risk = risks[0];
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
  const history = migrationHistory(cwd, tool, aliases, (path) => {
    let dir = cwd;
    for (const part of path.split("/").slice(0, -1)) {
      dir = join(dir, part);
      if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
    }
    return read(join(cwd, path));
  });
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
  const mode = lstatSync(join(cwd, file)).mode & 0o777;
  const path = split.path.map((s) => `scripts.${s}`).join(" -> ");
  const install = split.changes.get("postinstall");
  const kept = install ? ` Postinstall keeps ${install}.` : "";
  const reason = `Move ${split.command} from ${path} to the existing database.migrations: ${tool} job (${split.job}, ${history.count} SQL ${history.count === 1 ? "file" : "files"} in ${history.dir}).${kept} Build runs ${split.build.join(" && ")}. Verify the job's runtime database URL before deployment. A failed job blocks the web rollout.`;
  const id = createHash("sha256")
    .update(JSON.stringify(["fix/migrations/v1", cwd, inputs, mode, change, reason]))
    .digest("hex");
  return { kind: "edit" as const, file, mode, reason, id, ...change };
}
