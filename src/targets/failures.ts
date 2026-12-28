import { within } from "./clock.js";

export type Diagnostic = {
  stage:
    | "deployment"
    | "startup"
    | "migration"
    | "database"
    | "environment"
    | "http"
    | "dns"
    | "certificate"
    | "placement"
    | "unknown";
  evidence: string;
  nextStep: string;
  logs?: "unavailable" | "inconclusive" | "matched";
};

export type ReadDiagnostic = (timeoutMs: number) => Promise<Diagnostic | undefined>;

/** Once a failure is known, slow or denied logs must not replace its outcome. */
export async function readOptionalDiagnostic(read: ReadDiagnostic, remainingMs: number) {
  const ms = Math.min(5000, remainingMs);
  return within(ms, () => read(ms)).catch(() => undefined);
}

export function describeDiagnostic({ stage, evidence, nextStep, logs }: Diagnostic): string {
  return `Stage: ${stage}. ${evidence} ${logs === "unavailable" ? "Logs unavailable. " : ""}${nextStep}`;
}

/** Return only fixed guidance. Provider messages, even nested validation errors and
 * log lines, can echo arbitrary credentials. Never interpolate a match into output. */
const causes: [RegExp, Diagnostic["stage"], string, string][] = [
  [
    /\b(?:ERR_PNPM_(?:OUTDATED_LOCKFILE|FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE|NO_LOCKFILE)|YN0028)\b|npm ci.{0,150}(?:in sync|existing package-lock)|lockfile (?:would have been modified|needs to be updated|is not up to date)|frozen-lockfile.{0,100}(?:outdated|not up.to.date)/i,
    "deployment",
    "The dependency install reported a lockfile mismatch.",
    "Install failed. Run the project's package manager locally, commit the lockfile alongside package.json and retry the frozen install.",
  ],
  [
    /@prisma\/client did not initialize|cannot find module ['"](?:\.prisma\/client|@prisma\/client)|prisma client (?:has not been generated|is not generated)|prismaclientinitializationerror.{0,100}query engine/i,
    "deployment",
    "The build could not load Prisma Client.",
    "Build failed to load Prisma Client. Check that the schema is committed and run prisma generate before building the app.",
  ],
  [
    /missing (?:required )?(?:environment|env) variable|environment variable (?:not found|\w+ is (?:not set|missing|required))|\b\w{1,128} (?:is required but not set|is not defined in the environment)/i,
    "environment",
    "A required environment variable was reported missing.",
    "Configuration failed. Check the variable named in the host logs against epsylon.yaml and --env-file. For a build-time secret, check the build inputs and rerun epsylon plan.",
  ],
  [
    /\bP(?:3006|3009|3018)\b|(?:prisma migrate deploy|drizzle-kit migrate|database migration|migration [\w-]+) failed|failed to apply migration/i,
    "migration",
    "The migration command reported a failure.",
    "Migration failed. Check the failed SQL and migration history against the target database. Resolve any partial migration before retrying.",
  ],
  [
    /\bEADDRINUSE\b|listen EACCES|address already in use|failed to start server|container .{1,100} is unhealthy|could not find a production build in the ['"].next['"] directory/i,
    "startup",
    "The server failed to start or listen.",
    "Startup failed. Inspect the container logs and start command. Check that the production build exists and the app listens on 0.0.0.0:3000.",
  ],
  [
    /\bP1001\b/,
    "database",
    "Prisma reported an unreachable database (P1001).",
    "Check the database service, private hostname, port and network access from the application container before retrying.",
  ],
  [
    /\bP6001\b/,
    "database",
    "Prisma rejected the datasource (P6001).",
    "Check the connection protocol and generated Prisma client. A direct Postgres connection requires a compatible runtime client.",
  ],
];

export function failureHint(evidence: unknown): string {
  const match = diagnoseLogs(evidence);
  return match?.logs === "matched" ? match.nextStep : "";
}

export function diagnoseLogs(evidence: unknown): Diagnostic | undefined {
  // Both APIs can return JSON-encoded logs inside JSON. Bound the text scanned
  // and prefer recent output. Conflicting signatures are not a diagnosis.
  let text: string;
  try {
    text = (typeof evidence === "string" ? evidence : (JSON.stringify(evidence) ?? ""))
      .slice(-65536)
      .replace(/\\+[nrt]/g, " ")
      .replaceAll("\\", "")
      // Avoid interpreting URL components and credential values as error codes.
      .replace(/(?:[a-z][a-z0-9+.-]{0,20}:\/\/|Bearer\s+|[A-Z_][A-Z_0-9]{0,127}=)[^\s,"']+/gi, " ");
  } catch {
    return undefined;
  }
  const matches = causes.filter(
    ([pattern, stage]) =>
      pattern.test(text) ||
      (stage === "environment" &&
        /\b[A-Z][A-Z_0-9]{1,127} (?:must be set|is not set|is missing)\b/.test(text)),
  );
  if (matches.length > 1)
    return {
      stage: "unknown",
      evidence: "Several failure signatures match the logs.",
      logs: "inconclusive",
      nextStep:
        "Compare timestamps with this deployment and inspect the first failing operation in the host logs.",
    };
  if (!matches[0]) return undefined;
  const [, stage, description, nextStep] = matches[0];
  return { stage, evidence: description, nextStep, logs: "matched" };
}

/** A deployment log may include earlier build steps. Never infer a live build
 * or migration failure from an HTTP status or an old install message. */
export function startupDiagnostic(evidence: unknown): Diagnostic | undefined {
  if (!evidence) return undefined;
  const match = diagnoseLogs(evidence);
  if (!match || match.stage === "deployment" || match.stage === "migration")
    return {
      stage: "http",
      evidence: "The available logs do not establish a startup cause.",
      logs: "inconclusive",
      nextStep:
        "Inspect the current container logs at the time of the request and verify the route and proxy.",
    };
  if (match.stage === "environment")
    return {
      ...match,
      nextStep:
        "Compare the required runtime variable names with epsylon.yaml, --env-file and the running container environment.",
    };
  return match;
}

export function networkReason(error: unknown): string {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  if (!(cause instanceof Error)) return "request failed";
  return (
    cause.message.match(
      /\b(?:getaddrinfo )?(?:ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EAI_AGAIN|socket hang up)\b/,
    )?.[0] ?? "request failed"
  );
}
