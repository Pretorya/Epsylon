import { HOST_CREDENTIAL_VARIABLES } from "./host.js";
import type { ManifestV1 } from "./schema.js";

/** These belong to the runtime or the original platform, including in older manifests. */
const PLATFORM = new Set([
  "NODE_ENV",
  "CI",
  "PORT",
  "HOSTNAME",
  "NEXT_RUNTIME",
  "NEXT_PHASE",
  "NEXT_TELEMETRY_DISABLED",
  "VERCEL",
  "NETLIFY",
  "RAILWAY_ENVIRONMENT",
  "RAILWAY_ENVIRONMENT_ID",
  "RAILWAY_ENVIRONMENT_NAME",
  "GITHUB_ACTIONS",
  "PATH",
  "HOME",
  "PWD",
  "OLDPWD",
  "USER",
  "SHELL",
  "TMPDIR",
]);

export function isPlatformVariable(name: string): boolean {
  return PLATFORM.has(name) || name.startsWith("VERCEL_") || name.startsWith("__NEXT_");
}

/** Accept these from an explicit deploy file only, never from the operator's shell. */
export function isMachineVariable(name: string): boolean {
  return /^(?:(?:https?|all|no)_proxy|tz|lang)$/i.test(name);
}

export function applicationVariables(manifest: ManifestV1) {
  return manifest.environment.variables.filter(
    ({ name }) => !isPlatformVariable(name) && !HOST_CREDENTIAL_VARIABLES.includes(name),
  );
}

/** Only known aliases of the primary database. Replica URLs must stay independent. */
export const DIRECT_URL_NAMES = new Set([
  "DATABASE_URL_UNPOOLED",
  "DIRECT_URL",
  "DIRECT_DATABASE_URL",
]);

export function isPostgresUrl(name: string): boolean {
  return (
    DIRECT_URL_NAMES.has(name) ||
    ["DATABASE_URL", "POSTGRES_URL", "POSTGRES_PRISMA_URL", "POSTGRES_URL_NON_POOLING"].includes(
      name,
    )
  );
}
