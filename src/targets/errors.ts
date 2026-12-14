/** Missing token, compose, domain, or another input `deploy` needs before it calls Coolify. */
export const DEPLOY_PREREQUISITE = "DEPLOY_PREREQUISITE";

/** The Coolify API was called and did not accept the deploy. */
export const DEPLOY_FAILED = "DEPLOY_FAILED";

export class DeployPrerequisiteError extends Error {
  /** Coolify database created by this run before the failure (ADR-0011); the command saves it. */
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
  /** Coolify database created by this run before the failure (ADR-0011); the command saves it. */
  databaseUuid?: string;
  readonly code = DEPLOY_FAILED;
  readonly serviceUuid?: string;

  constructor(message: string, serviceUuid?: string) {
    super(message);
    this.name = "DeployFailedError";
    if (serviceUuid !== undefined) {
      this.serviceUuid = serviceUuid;
    }
  }
}
