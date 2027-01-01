import type { BuildInputs } from "../detectors/build-inputs.js";
import type { DatabaseQuery } from "../detectors/database-queries.js";
import type { MigrationRisk } from "../detectors/migrations.js";
import { type RouteEvidence, routeName } from "../detectors/source-review.js";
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
          ? "The build secret is enabled. Review this setting. Never expose a production database to a build."
          : "Prefer runtime access. Never set build: true for a production database.");
    } else if (isPostgresUrl(name)) {
      action =
        "Keep the connection private at runtime. Never opt a production database into a build. Use build: true only for a reviewed isolated input.";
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
    "Move the query to request time if the page needs live data. For static output, use an isolated database reachable from the builder. Never connect production to the build. A URL alone cannot establish connectivity.",
  "build-query":
    "Move the read out of the build or module initialization. If required for generation, use an isolated database reachable from the builder. Never connect production to the build.",
  runtime: "Keep credentials at runtime. Check database connectivity from the running app.",
  uncertain:
    "Trace callers and check the route rendering mode before granting database access to a build.",
};

function recommendation(
  phase: DatabaseQuery["phase"],
  kind: RouteEvidence["kind"],
  file: string,
  staticHook: boolean,
) {
  if (phase === "runtime" && (kind === "client" || kind === "validation"))
    return "This runs inside a request. Check the runtime inputs and availability before changing rendering.";
  if (kind === "client" || kind === "validation")
    return "Check input validation separately. Client construction or a missing URL can fail during module collection. Defer initialization inside the request path and verify the runtime connection. A build secret supplies a value only.";
  if (kind === "conditional-import")
    return "Inspect the import condition and its caller manually. Importing a client does not prove a read.";
  if (phase === "uncertain")
    return "Review the caller, branch and route settings manually. Trace actual execution before changing rendering or caching. Keep private credentials at runtime.";
  if (phase === "runtime")
    return kind === "external-request"
      ? "Keep the integration key private and verify the runtime service."
      : queryActions.runtime;
  const remote = kind === "external-request";
  const route = routeName(file);
  const boundary = /^(src\/)?pages\//.test(file)
    ? "For a server-rendered page, review getServerSideProps and remove incompatible static hooks."
    : staticHook
      ? "Keep static parameter generation independent of live reads. Move live work into the request handler."
      : "For an App Router page, consider awaiting connection() before the read or reviewing force-dynamic.";
  const location =
    phase === "build-query"
      ? "Defer module-level access into a request handler. A dynamic route still imports its modules."
      : "For live data, move the read to request time and review the route's revalidation policy.";
  const alternative = remote
    ? "For static prices, use a reviewed snapshot or a sandbox integration."
    : "For static data, use a reviewed snapshot or an isolated database reachable from the builder. Never connect production to the build.";
  return [
    location,
    route
      ? `${boundary} Request rendering can reduce caching, requires a live service at runtime and is incompatible with static export.`
      : "",
    alternative,
    "A private build secret can satisfy validation but cannot provide network access.",
  ]
    .filter(Boolean)
    .join(" ");
}

export function routeAccess(queries: DatabaseQuery[], linked: RouteEvidence[]) {
  const direct = queries.map((q) => {
    const route = routeName(q.source.replace(/:\d+$/, ""));
    return { ...q, kind: "query" as const, ...(route ? { route } : {}) };
  });
  return [...direct, ...linked].map((q) => ({
    ...q,
    confidence: "possible",
    phase: q.phase === "build-query" && q.kind !== "query" ? "collection" : q.phase,
    action: recommendation(
      q.phase,
      q.kind,
      ("via" in q ? q.via : q.source).replace(/:\d+$/, ""),
      q.evidence.includes("static generation hook"),
    ),
  }));
}

/** Keep per-route evidence in JSON and present identical guidance once in the CLI. */
export function routeMessages(routes: ReturnType<typeof routeAccess>) {
  const groups = new Map<string, { phase: string; locations: Set<string>; advice: string }>();
  for (const finding of routes) {
    const { phase, confidence, evidence, action, route, source } = finding;
    const via =
      "via" in finding && finding.via !== source.split(":")[0] ? ` via ${finding.via}` : "";
    const advice = `(${confidence}, ${phase}): ${evidence}. ${action}`;
    const group = groups.get(advice) ?? { phase, locations: new Set<string>(), advice };
    group.locations.add(`${route ? `${route} · ` : ""}${source}${via}`);
    groups.set(advice, group);
  }
  return Array.from(groups.values(), ({ phase, locations, advice }) => ({
    phase,
    message: `${[...locations].join(", ")} ${advice}`,
  }));
}

/** Keep query locations even if another check already accounts for the URL. */
export function databaseAccess(
  inputs: ReturnType<typeof buildDiagnostics>,
  routes: ReturnType<typeof routeAccess>,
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
    ...routes,
    ...risks.map((r) => ({
      source: r.path,
      phase: "migration",
      evidence: `${r.kind} migration hook`,
      confidence: r.kind === "direct" ? "confirmed" : "possible",
      action: r.action,
    })),
  ];
}
