import { isMachineVariable, isPlatformVariable } from "../manifest/environment.js";
import { HOST_CREDENTIAL_VARIABLES } from "../manifest/host.js";
import type { ManifestV1 } from "../manifest/schema.js";
import { isSecretEnvName, scanEnv } from "./env-scan.js";

export type EnvironmentFragment = Pick<ManifestV1, "environment">;

/**
 * Inventory of environment variable names. A name is required when source code
 * reads it without a fallback. Build hints alone never add deployment variables.
 */
export function detectEnvironment(cwd: string, usage = scanEnv(cwd)): EnvironmentFragment {
  const names = [...new Set([...usage.declared, ...usage.application])]
    .filter((name) => !isPlatformVariable(name) && !HOST_CREDENTIAL_VARIABLES.includes(name))
    .sort();
  const vercelVariables = [...usage.referenced].filter((name) => /^VERCEL_.+/.test(name)).sort();

  return {
    environment: {
      ...(vercelVariables.length ? { vercelVariables } : {}),
      variables: names.map((name) => ({
        name,
        required: usage.application.has(name) && !isMachineVariable(name),
        secret: isSecretEnvName(name),
      })),
    },
  };
}
