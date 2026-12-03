import type { ManifestV1 } from "../manifest/schema.js";

/**
 * Deployment host. Coolify is the only MVP implementation; another host can
 * be added later without rewriting commands (ADR-0001).
 */
export interface TargetDeployInput {
  cwd: string;
  manifest: ManifestV1;
  env: NodeJS.ProcessEnv;
}

export interface TargetDeployResult {
  /** Service uuid. The user copies this into `target.coolify.applicationUuid`. */
  serviceUuid: string;
  /** True when this call created the service. An update of an existing uuid is false. */
  created: boolean;
  /** HTTPS URL requested for this deploy. `status` has no domain field and returns null. */
  url: string | null;
  domains: readonly string[];
}

export interface Target {
  /** Check local inputs and that the token can see a project and a server. Does not deploy. */
  validate(input: TargetDeployInput): Promise<void>;
  deploy(input: TargetDeployInput): Promise<TargetDeployResult>;
  /** Read the service named by `target.coolify.applicationUuid`. */
  status(input: TargetDeployInput): Promise<TargetDeployResult>;
}
