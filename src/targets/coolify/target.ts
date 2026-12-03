import type { ManifestV1 } from "../../manifest/schema.js";
import { DeployFailedError, DeployPrerequisiteError } from "../errors.js";
import type { Target, TargetDeployInput, TargetDeployResult } from "../target.js";
import { CoolifyClient, type CoolifyCreateBody } from "./client.js";
import {
  blankToUndefined,
  collectServiceEnv,
  domainAlreadyAttached,
  readDeployFiles,
  requirePublicUrl,
  requireToken,
  resolveApiUrl,
  type ServiceEnv,
  selectUuid,
} from "./inputs.js";

export interface CoolifyTargetOptions {
  fetch?: typeof fetch;
}

interface DeployPlan {
  client: CoolifyClient;
  composeYaml: string;
  serviceName: string;
  publicUrl: string;
  projectUuid: string;
  serverUuid: string;
  environmentName: string;
  environmentUuid: string | undefined;
  serviceUuid: string | null;
  envs: readonly ServiceEnv[];
}

/**
 * Creates or updates a Coolify Compose service (ADR-0006).
 * The manifest field `applicationUuid` stores the service uuid, not an application uuid.
 * This class does not write `epsylon.yaml`.
 */
export class CoolifyTarget implements Target {
  private readonly fetchImpl: typeof fetch | undefined;

  constructor(options: CoolifyTargetOptions = {}) {
    this.fetchImpl = options.fetch;
  }

  async validate(input: TargetDeployInput): Promise<void> {
    await this.prepare(input);
  }

  async deploy(input: TargetDeployInput): Promise<TargetDeployResult> {
    const plan = await this.prepare(input);
    const encoded = Buffer.from(plan.composeYaml, "utf8").toString("base64");
    if (plan.serviceUuid === null) {
      const created = await plan.client.createService(createBody(input.manifest, plan, encoded));
      try {
        await pushEnv(plan.client, created.uuid, plan.envs);
      } catch (error) {
        throw rememberService(error, created.uuid);
      }
      return {
        serviceUuid: created.uuid,
        created: true,
        url: plan.publicUrl,
        domains: created.domains,
      };
    }

    const updated = await plan.client.updateService(plan.serviceUuid, {
      name: input.manifest.project.name,
      docker_compose_raw: encoded,
      instant_deploy: true,
    });
    let domains = updated.domains;
    if (!domainAlreadyAttached(domains, plan.publicUrl)) {
      const attached = await plan.client.updateService(plan.serviceUuid, {
        urls: [{ name: plan.serviceName, url: plan.publicUrl }],
        instant_deploy: true,
      });
      domains = attached.domains;
    }
    await pushEnv(plan.client, plan.serviceUuid, plan.envs);
    return {
      serviceUuid: plan.serviceUuid,
      created: false,
      url: plan.publicUrl,
      domains,
    };
  }

  async status(input: TargetDeployInput): Promise<TargetDeployResult> {
    const uuid = input.manifest.target.coolify.applicationUuid;
    if (uuid === null) {
      throw new DeployPrerequisiteError(
        "target.coolify.applicationUuid is not set. Deploy once, then save the printed service uuid.",
      );
    }
    const service = await this.clientFor(input).getService(uuid);
    return { serviceUuid: service.uuid, created: false, url: null, domains: [] };
  }

  private async prepare(input: TargetDeployInput): Promise<DeployPlan> {
    requireToken(input.env);
    resolveApiUrl(input.manifest.target.coolify.apiUrl, input.env.COOLIFY_URL);
    const files = readDeployFiles(input.cwd);
    const publicUrl = requirePublicUrl(input.env);
    const envs = collectServiceEnv(input.manifest, input.env);
    const client = this.clientFor(input);
    const projects = await client.listProjects();
    const servers = await client.listServers();
    return {
      client,
      composeYaml: files.composeYaml,
      serviceName: files.serviceName,
      publicUrl,
      projectUuid: selectUuid(
        projects,
        input.env.COOLIFY_PROJECT_UUID,
        "project",
        "COOLIFY_PROJECT_UUID",
      ),
      serverUuid: selectUuid(
        servers,
        input.env.COOLIFY_SERVER_UUID,
        "server",
        "COOLIFY_SERVER_UUID",
      ),
      environmentName: blankToUndefined(input.env.COOLIFY_ENVIRONMENT_NAME) ?? "production",
      environmentUuid: blankToUndefined(input.env.COOLIFY_ENVIRONMENT_UUID),
      serviceUuid: input.manifest.target.coolify.applicationUuid,
      envs,
    };
  }

  private clientFor(input: TargetDeployInput): CoolifyClient {
    const token = requireToken(input.env);
    const apiUrl = resolveApiUrl(input.manifest.target.coolify.apiUrl, input.env.COOLIFY_URL);
    if (this.fetchImpl === undefined) {
      return new CoolifyClient({ apiUrl, token });
    }
    return new CoolifyClient({ apiUrl, token, fetch: this.fetchImpl });
  }
}

function createBody(manifest: ManifestV1, plan: DeployPlan, encoded: string): CoolifyCreateBody {
  const shared = {
    name: manifest.project.name,
    project_uuid: plan.projectUuid,
    server_uuid: plan.serverUuid,
    docker_compose_raw: encoded,
    instant_deploy: true as const,
    urls: [{ name: plan.serviceName, url: plan.publicUrl }],
  };
  if (plan.environmentUuid !== undefined) {
    return { ...shared, environment_uuid: plan.environmentUuid };
  }
  return { ...shared, environment_name: plan.environmentName };
}

async function pushEnv(
  client: CoolifyClient,
  uuid: string,
  envs: readonly ServiceEnv[],
): Promise<void> {
  if (envs.length === 0) {
    return;
  }
  await client.upsertEnvs(uuid, envs);
}

/** The service exists even when a later call fails. The uuid has to be saved or the next run creates another one. */
function rememberService(error: unknown, uuid: string): Error {
  const message = error instanceof Error ? error.message : "deploy failed";
  const withUuid = `${message} Coolify service ${uuid} was created. Set target.coolify.applicationUuid to that value before retrying.`;
  if (error instanceof DeployPrerequisiteError) {
    return new DeployPrerequisiteError(withUuid);
  }
  return new DeployFailedError(withUuid);
}
