/** Missing token, compose, domain, or another input `deploy` needs before it calls Coolify. */
export const DEPLOY_PREREQUISITE = "DEPLOY_PREREQUISITE";

/** The Coolify API was called and did not accept the deploy. */
export const DEPLOY_FAILED = "DEPLOY_FAILED";

export class DeployPrerequisiteError extends Error {
  readonly code = DEPLOY_PREREQUISITE;

  constructor(message: string) {
    super(message);
    this.name = "DeployPrerequisiteError";
  }
}

export class DeployFailedError extends Error {
  readonly code = DEPLOY_FAILED;

  constructor(message: string) {
    super(message);
    this.name = "DeployFailedError";
  }
}
