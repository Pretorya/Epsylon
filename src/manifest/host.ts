import type { ManifestV1 } from "./schema.js";

/** A deployment host Epsylon supports: the name of its block under `target` (ADR-0012). */
export type HostId = "coolify";

/** API credentials of the hosts. Never copied onto the application, whatever the manifest lists. */
export const HOST_CREDENTIAL_VARIABLES: readonly string[] = ["COOLIFY_TOKEN"];

/**
 * What code outside `src/targets/` needs from the manifest's `target` block, the same for every
 * host. Read it with {@link manifestHost} rather than through `manifest.target.<host>`.
 */
export interface ManifestHost {
  id: HostId;
  /** Name for messages, such as `Coolify`. */
  label: string;
  /** The application `deploy` saved, or `null` before the first one. */
  applicationId: string | null;
  /** The standalone Postgres `deploy` saved (ADR-0011), or `null`. */
  databaseId: string | null;
  /** The backup schedule `deploy` keeps, or `null` without a `backup` block. */
  backup: { storage: string; schedule: string } | null;
  /** Paths of these values in `epsylon.yaml`, for messages. */
  fields: { application: string; database: string; backup: string };
}

export function manifestHost(manifest: ManifestV1): ManifestHost {
  const { applicationUuid, databaseUuid, backup } = manifest.target.coolify;
  return {
    id: "coolify",
    label: "Coolify",
    applicationId: applicationUuid,
    databaseId: databaseUuid ?? null,
    backup: backup === undefined ? null : { storage: backup.storage, schedule: backup.schedule },
    fields: {
      application: "target.coolify.applicationUuid",
      database: "target.coolify.databaseUuid",
      backup: "target.coolify.backup",
    },
  };
}
