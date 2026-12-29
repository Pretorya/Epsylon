import type { Diagnostic } from "./failures.js";

/** Missing token, compose, domain, or another input `deploy` needs before it calls the host. */
export const DEPLOY_PREREQUISITE = "DEPLOY_PREREQUISITE";

/** The host's API was called and did not accept the deploy. */
export const DEPLOY_FAILED = "DEPLOY_FAILED";

export class DeployPrerequisiteError extends Error {
  /** Database created by this run before the failure (ADR-0011); the command saves it. */
  databaseUuid?: string;
  readonly code = DEPLOY_PREREQUISITE;
  readonly serviceUuid?: string;

  constructor(message: string, serviceUuid?: string) {
    super(message);
    this.name = "DeployPrerequisiteError";
    if (serviceUuid !== undefined) {
      this.serviceUuid = serviceUuid;
    }
  }
}

export class DeployFailedError extends Error {
  /** Database created by this run before the failure (ADR-0011); the command saves it. */
  databaseUuid?: string;
  readonly code = DEPLOY_FAILED;
  diagnostic?: Diagnostic;
  readonly serviceUuid?: string;

  constructor(message: string, serviceUuid?: string) {
    super(message);
    this.name = "DeployFailedError";
    if (serviceUuid !== undefined) {
      this.serviceUuid = serviceUuid;
    }
  }
}
