import type { ManifestV1 } from "../manifest/schema.js";
import { isSecretEnvName, scanEnv } from "./env-scan.js";

export type EnvironmentFragment = Pick<ManifestV1, "environment">;

/**
 * Inventory of environment variable names. A name is required when source code
 * reads it; otherwise it stays optional. Values are never recorded.
 */
export function detectEnvironment(cwd: string): EnvironmentFragment {
  const usage = scanEnv(cwd);
  const names = [...new Set([...usage.declared, ...usage.referenced])].sort();

  return {
    environment: {
      variables: names.map((name) => ({
        name,
        required: usage.referenced.has(name),
        secret: isSecretEnvName(name),
      })),
    },
  };
}
