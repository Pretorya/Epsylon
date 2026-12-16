import type { ManifestHost } from "../manifest/host.js";
import type { ManifestV1 } from "../manifest/schema.js";
import { isEuDestination } from "../rules/evaluators/declared.js";
import { DeployPrerequisiteError } from "./errors.js";

/**
 * Checks on a host's `backup` block that do not depend on the host (ADR-0011). They throw
 * `DEPLOY_PREREQUISITE` and run before any call.
 */

/** Five cron fields with single spaces. Also stops when there is no database to back up. */
export function requireBackupSchedule(
  manifest: ManifestV1,
  host: ManifestHost,
  schedule: string,
): string {
  if (!manifest.database.postgres.detected) {
    throw new DeployPrerequisiteError(
      `${host.fields.backup} is set, but no Postgres was detected, so there is no ${host.label} database to back up. Remove the block, or run epsylon init --update if the app now uses Postgres.`,
    );
  }
  const normalized = schedule.trim().split(/\s+/).join(" ");
  if (normalized.split(" ").length !== 5) {
    throw new DeployPrerequisiteError(
      `${host.fields.backup}.schedule "${schedule}" is not five cron fields.`,
    );
  }
  return normalized;
}

/** `deploy` only sends backups to the EU, as declared in the manifest. */
export function requireEuBackup(manifest: ManifestV1, host: ManifestHost): void {
  const region = manifest.compliance.backup?.destinationRegion ?? null;
  if (region === null || region === "") {
    throw new DeployPrerequisiteError(
      `${host.fields.backup} is set, but compliance.backup.destinationRegion is not. Declare where the bucket is (an EU country code such as FR, or a region such as eu-west-3 or fr-par): deploy only sends backups to the EU.`,
    );
  }
  if (!isEuDestination(region)) {
    throw new DeployPrerequisiteError(
      `compliance.backup.destinationRegion ${region} is not in the EU: deploy only sends backups to the EU. Use a bucket in the EU and declare its region.`,
    );
  }
}
