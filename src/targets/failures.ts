/** Return only fixed guidance. Provider messages, even nested validation errors and
 * log lines, can echo arbitrary credentials. Never interpolate a match into output. */
const causes: [RegExp, string][] = [
  [
    /\b(?:ERR_PNPM_(?:OUTDATED_LOCKFILE|FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE|NO_LOCKFILE)|YN0028)\b|npm ci.{0,150}(?:in sync|existing package-lock)|lockfile (?:would have been modified|needs to be updated|is not up to date)|frozen-lockfile.{0,100}(?:outdated|not up.to.date)/i,
    "Install failed. Run the project's package manager locally, commit the lockfile alongside package.json and retry the frozen install.",
  ],
  [
    /@prisma\/client did not initialize|cannot find module ['"](?:\.prisma\/client|@prisma\/client)|prisma client (?:has not been generated|is not generated)|prismaclientinitializationerror.{0,100}query engine/i,
    "Build failed to load Prisma Client. Check that the schema is committed and run prisma generate before building the app.",
  ],
  [
    /missing (?:required )?(?:environment|env) variable|environment variable (?:not found|\w+ is (?:not set|missing|required))|\b\w{1,128} (?:is required but not set|is not defined in the environment)/i,
    "Configuration failed. Check the variable named in the host logs against epsylon.yaml and --env-file. For a build-time secret, check the build inputs and rerun epsylon plan.",
  ],
  [
    /\bP(?:3006|3009|3018)\b|(?:prisma migrate deploy|drizzle-kit migrate|database migration|migration [\w-]+) failed|failed to apply migration/i,
    "Migration failed. Check the failed SQL and migration history against the target database. Resolve any partial migration before retrying.",
  ],
  [
    /\bEADDRINUSE\b|listen EACCES|address already in use|failed to start server|container .{1,100} is unhealthy|could not find a production build in the ['"].next['"] directory/i,
    "Startup failed. Inspect the container logs and start command. Check that the production build exists and the app listens on 0.0.0.0:3000.",
  ],
];

export function failureHint(evidence: unknown): string {
  // Both APIs can return JSON-encoded logs inside JSON. Bound the text scanned
  // and prefer recent output. Conflicting signatures are not a diagnosis.
  let text: string;
  try {
    text = (typeof evidence === "string" ? evidence : (JSON.stringify(evidence) ?? ""))
      .slice(-65536)
      .replaceAll("\\", "");
  } catch {
    return "";
  }
  const matches = causes.filter(([pattern]) => pattern.test(text));
  return matches.length === 1 ? (matches[0]?.[1] ?? "") : "";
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
