import { POSTGRES_DB, POSTGRES_USER } from "../../generators/docker.js";
import { postgresImage, postgresMajor } from "../../manifest/postgres.js";
import type { ManifestV1 } from "../../manifest/schema.js";
import { connectionValues, databaseName } from "../postgres.js";
import type { CoolifyPostgresBody } from "./client.js";
import type { ServiceEnv } from "./inputs.js";

/** The connection variables as Coolify takes them. Secret: Coolify shows them once. */
export function connectionEnv(
  manifest: ManifestV1,
  databaseUuid: string,
  password: string,
): ServiceEnv[] {
  return [...connectionValues(manifest, databaseUuid, password)].map(([key, value]) => ({
    key,
    value,
    is_shown_once: true,
  }));
}

export function postgresBody(
  manifest: ManifestV1,
  password: string,
  placement: {
    projectUuid: string;
    serverUuid: string;
    environmentName: string;
    environmentUuid: string | undefined;
  },
): CoolifyPostgresBody {
  const body: CoolifyPostgresBody = {
    name: databaseName(manifest),
    project_uuid: placement.projectUuid,
    server_uuid: placement.serverUuid,
    // Coolify selects the volume mount from the image tag at creation (ADR-0011).
    image: postgresImage(postgresMajor(manifest)),
    postgres_user: POSTGRES_USER,
    postgres_password: password,
    postgres_db: POSTGRES_DB,
    is_public: false,
    instant_deploy: true,
  };
  if (placement.environmentUuid !== undefined) {
    body.environment_uuid = placement.environmentUuid;
  } else {
    body.environment_name = placement.environmentName;
  }
  return body;
}
