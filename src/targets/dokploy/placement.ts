import { dokployBlock } from "../../manifest/host.js";
import type { ManifestV1 } from "../../manifest/schema.js";
import { DeployPrerequisiteError } from "../errors.js";
import { blankToUndefined } from "../inputs.js";
import type { DokployClient, DokployCompose } from "./client.js";
import { DOKPLOY_ENVIRONMENT_ID, selectEnvironment, selectServer } from "./inputs.js";

type Field = "composeId" | "postgresId" | "migrationId";
type Resource = Pick<DokployCompose, "id" | "environmentId" | "serverId">;
export type Placement = { serverId: string | null; environmentId: string };

export function creationFields({ serverId, environmentId }: Placement) {
  return { environmentId, ...(serverId === null ? {} : { serverId }) };
}

function label(field: Field, id: string) {
  const name =
    field === "postgresId"
      ? "database"
      : field === "migrationId"
        ? "migration worker"
        : "application";
  return `Dokploy ${name} ${id} (target.dokploy.${field})`;
}

export function verifyPlacement(field: Field, resource: Resource, expected: Placement) {
  const name = label(field, resource.id);
  if (resource.serverId === undefined || !resource.environmentId)
    throw new DeployPrerequisiteError(
      `${name} has unverifiable placement. Check serverId and environmentId in Dokploy and the API key's read permissions.`,
    );
  if (
    resource.serverId !== expected.serverId ||
    resource.environmentId !== expected.environmentId
  ) {
    const location =
      resource.serverId === null ? "local server" : `remote server ${resource.serverId}`;
    throw new DeployPrerequisiteError(
      `${name} is on the ${location} in environment ${resource.environmentId}. Expected ${expected.serverId ?? "local"} in ${expected.environmentId}. Check target.dokploy.serverId and ${DOKPLOY_ENVIRONMENT_ID}. Restore the original selection or migrate separately.`,
    );
  }
}

async function saved<T extends Resource>(
  field: Field,
  id: string | null | undefined,
  find: (id: string) => Promise<T | null>,
) {
  if (!id) return null;
  let resource: T | null;
  try {
    resource = await find(id);
  } catch (error) {
    const detail =
      error instanceof DeployPrerequisiteError
        ? error.message
        : "Check the API key's read permissions and the resource in Dokploy.";
    throw new DeployPrerequisiteError(`Cannot verify ${label(field, id)}. ${detail}`);
  }
  if (!resource || resource.id !== id)
    throw new DeployPrerequisiteError(
      `${label(field, id)} was not found or the returned ID differs. Check the saved ID and its visibility in Dokploy before retrying.`,
    );
  return resource;
}

/** Resolve every saved ID before any write, even if migrations were just disabled. */
export async function resolvePlacement(
  client: DokployClient,
  manifest: ManifestV1,
  env: NodeJS.ProcessEnv,
) {
  const block = dokployBlock(manifest);
  const selection = await selectServer(client, block.serverId);
  const existing = await saved("composeId", block.composeId, (id) => client.findCompose(id));
  const worker = await saved("migrationId", block.migrationId, (id) => client.findCompose(id));
  const database = await saved("postgresId", block.postgresId, (id) => client.findPostgres(id));
  // Keep the environment of an earlier deployment (including a partial first run)
  // unless the operator supplied one. The server always comes from the manifest.
  const environments = await client.listEnvironments();
  const requested = blankToUndefined(env[DOKPLOY_ENVIRONMENT_ID]);
  const prior = existing ?? database ?? worker;
  if (!requested && prior && !environments.some(({ id }) => id === prior.environmentId)) {
    const field = existing ? "composeId" : database ? "postgresId" : "migrationId";
    throw new DeployPrerequisiteError(
      `Cannot verify the environment of ${label(field, prior.id)}. Check the project's visibility and ${DOKPLOY_ENVIRONMENT_ID}.`,
    );
  }
  const environmentId = selectEnvironment(
    environments,
    requested ?? prior?.environmentId ?? undefined,
  );
  const placement = { ...selection, environmentId };
  if (existing) verifyPlacement("composeId", existing, placement);
  if (worker) verifyPlacement("migrationId", worker, placement);
  if (database) verifyPlacement("postgresId", database, placement);
  return { ...placement, existing, database, worker };
}
