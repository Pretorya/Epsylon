import type { BuildInputs } from "../detectors/build-inputs.js";
import type { DatabaseQuery } from "../detectors/database-queries.js";
import type { MigrationRisk } from "../detectors/migrations.js";
import { kvUrlNames } from "../generators/docker.js";
import { isPlatformVariable, isPostgresUrl } from "../manifest/environment.js";
import { HOST_CREDENTIAL_VARIABLES } from "../manifest/host.js";
import type { ManifestV1 } from "../manifest/schema.js";
import { connectionVariableNames } from "../targets/postgres.js";

/** A script reference alone must never opt the operator's shell into deployment. */
export function buildDiagnostics(inputs: BuildInputs, manifest: ManifestV1) {
  const variables = new Map(manifest.environment.variables.map((v) => [v.name, v]));
  const managed = new Set(kvUrlNames(manifest));
  if (manifest.database.postgres.detected) {
    for (const name of connectionVariableNames(manifest)) managed.add(name);
  }
  return [...inputs.keys()].sort().flatMap((name) => {
    const evidence = inputs.get(name);
    if (
      !evidence ||
      name.startsWith("EPSYLON_") ||
      isPlatformVariable(name) ||
      HOST_CREDENTIAL_VARIABLES.includes(name)
    )
      return [];
    const variable = variables.get(name);
    const kind = name.startsWith("NEXT_PUBLIC_") ? "public" : "server";
    const declare = variable ? "" : "If needed, add this name to environment.variables first. ";
    let action: string;
    if (kind === "public") {
      action = variable?.secret
        ? "Rename the private variable without NEXT_PUBLIC_. It is excluded from build arguments."
        : "Set this public build argument before building if needed. Its value can reach the browser.";
    } else if (managed.has(name)) {
      action =
        "Epsylon manages this connection. Leave it out of the shell and --env-file. " +
        (variable?.build
          ? "The build secret is enabled."
          : "Prefer runtime access. Set build: true only for a trusted build that needs the secret.");
    } else {
      action = variable?.build
        ? "Supply the opted-in build secret on every deploy."
        : "Server variables default to runtime only. If needed, set build: true and supply the secret with deploy --env-file. Never use a public argument.";
    }
    if (evidence.queryPhase) action += ` ${queryActions[evidence.queryPhase]}`;
    else if (isPostgresUrl(name))
      action +=
        " Check the variable before testing network access. A URL alone cannot make the database reachable.";
    return [{ name, kind, ...evidence, action: declare + action }];
  });
}

export function buildMessages(inputs: ReturnType<typeof buildDiagnostics>) {
  const groups = new Map<string, string[]>();
  for (const input of inputs) {
    const list = groups.get(input.action) ?? [];
    list.push(
      `${input.name} (${input.confidence} ${input.kind}, ${input.source}, ${input.reason})`,
    );
    groups.set(input.action, list);
  }
  return Array.from(groups, ([action, names]) => `Build inputs: ${names.join(", ")}. ${action}`);
}

const queryActions = {
  prerender:
    "Move the query to request time if the page needs live data. For static output, use an isolated database reachable from the builder. A URL alone cannot establish connectivity.",
  "build-query":
    "Move the read out of the build or module initialization. If required for generation, use an isolated database reachable from the builder.",
  runtime: "Keep credentials at runtime. Check database connectivity from the running app.",
  uncertain:
    "Trace callers and check the route rendering mode before granting database access to a build.",
};

/** Keep query locations even if another check already accounts for the URL. */
export function databaseAccess(
  inputs: ReturnType<typeof buildDiagnostics>,
  queries: DatabaseQuery[],
  risks: MigrationRisk[],
) {
  const validations = inputs.filter((i) => isPostgresUrl(i.name) && !i.queryPhase);
  return [
    ...validations.map((i) => ({
      source: i.source,
      phase: ["build validation", "module-level validation", "environment schema"].includes(
        i.reason,
      )
        ? "validation"
        : "build-input",
      evidence: `${i.name} (${i.reason})`,
      confidence: i.confidence,
      action:
        "Check the variable name and validation guard first. A variable check alone does not establish a database connection.",
    })),
    ...queries.map((q) => ({ ...q, confidence: "possible", action: queryActions[q.phase] })),
    ...risks.map((r) => ({
      source: r.path,
      phase: "migration",
      evidence: `${r.kind} migration hook`,
      confidence: r.kind === "direct" ? "confirmed" : "possible",
      action: r.action,
    })),
  ];
}
