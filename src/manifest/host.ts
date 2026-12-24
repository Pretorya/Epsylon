import type { ManifestV1 } from "./schema.js";

/** A deployment host Epsylon supports: the name of its block under `target` (ADR-0012). */
export const HOST_IDS = ["coolify", "dokploy"] as const;
export type HostId = (typeof HOST_IDS)[number];

/** API credentials of the hosts. Never copied onto the application, whatever the manifest lists. */
export const HOST_CREDENTIAL_VARIABLES: readonly string[] = ["COOLIFY_TOKEN", "DOKPLOY_API_KEY"];

/** Names of the fields where `deploy` saves what it creates, in each host's block. */
export const HOST_ID_FIELDS = {
  coolify: { application: "applicationUuid", database: "databaseUuid", migration: "migrationUuid" },
  dokploy: { application: "composeId", database: "postgresId", migration: "migrationId" },
} as const satisfies Record<HostId, { application: string; database: string; migration: string }>;

export type CoolifyBlock = NonNullable<ManifestV1["target"]["coolify"]>;
export type DokployBlock = NonNullable<ManifestV1["target"]["dokploy"]>;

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
  const { coolify, dokploy } = manifest.target;
  if (dokploy !== undefined) {
    const { composeId, postgresId, backup } = dokploy;
    return {
      id: "dokploy",
      label: "Dokploy",
      applicationId: composeId,
      databaseId: postgresId ?? null,
      backup:
        backup === undefined ? null : { storage: backup.destinationId, schedule: backup.schedule },
      fields: fieldPaths("dokploy"),
    };
  }
  const { applicationUuid, databaseUuid, backup } = coolify ?? coolifyBlock(manifest);
  return {
    id: "coolify",
    label: "Coolify",
    applicationId: applicationUuid,
    databaseId: databaseUuid ?? null,
    backup: backup === undefined ? null : { storage: backup.storage, schedule: backup.schedule },
    fields: fieldPaths("coolify"),
  };
}

/** For code that only runs with a Coolify manifest. */
export function coolifyBlock(manifest: ManifestV1): CoolifyBlock {
  const block = manifest.target.coolify;
  if (block === undefined) {
    throw new Error("epsylon.yaml has no target.coolify block");
  }
  return block;
}

/** For code that only runs with a Dokploy manifest. */
export function dokployBlock(manifest: ManifestV1): DokployBlock {
  const block = manifest.target.dokploy;
  if (block === undefined) {
    throw new Error("epsylon.yaml has no target.dokploy block");
  }
  return block;
}

function fieldPaths(id: HostId): ManifestHost["fields"] {
  const names = HOST_ID_FIELDS[id];
  return {
    application: `target.${id}.${names.application}`,
    database: `target.${id}.${names.database}`,
    backup: `target.${id}.backup`,
  };
}
