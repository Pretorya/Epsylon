import { DeployPrerequisiteError } from "../errors.js";
import {
  blankToUndefined,
  type EnvValue,
  gitRepositoryForDeployKey,
  gitRepositoryUrlForCreate,
  type HostNames,
  requireRepository,
} from "../inputs.js";
import type { DokployClient, DokployEnvironment } from "./client.js";

export const DOKPLOY_API_KEY = "DOKPLOY_API_KEY";
export const DOKPLOY_DOMAIN = "DOKPLOY_DOMAIN";
/** Where to create the application. Only needed when the key sees more than one project. */
export const DOKPLOY_ENVIRONMENT_ID = "DOKPLOY_ENVIRONMENT_ID";
/** Id of an SSH key already stored in Dokploy, for a private repository (ADR-0007). */
export const DOKPLOY_SSH_KEY_ID = "DOKPLOY_SSH_KEY_ID";

export const DOKPLOY_NAMES: HostNames = {
  label: "Dokploy",
  urlField: "target.dokploy.apiUrl",
  urlEnv: "DOKPLOY_URL",
  domainEnv: DOKPLOY_DOMAIN,
};

/** `{origin}/api`. A URL that already ends in `/api` is left alone. */
export function dokployApiRoot(apiUrl: string): string {
  if (!URL.canParse(apiUrl)) {
    throw new DeployPrerequisiteError("Dokploy URL is not a valid URL.");
  }
  const url = new URL(apiUrl);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new DeployPrerequisiteError("Dokploy URL must be http or https.");
  }
  if (url.username !== "" || url.password !== "") {
    throw new DeployPrerequisiteError("Dokploy URL must not include credentials.");
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path.endsWith("/api") ? path : `${path}/api`}`;
}

export function requireApiKey(env: NodeJS.ProcessEnv): string {
  const key = blankToUndefined(env[DOKPLOY_API_KEY]);
  if (key === undefined) {
    throw new DeployPrerequisiteError(`${DOKPLOY_API_KEY} is not set.`);
  }
  return key;
}

export interface GitSource {
  url: string;
  branch: string;
  sshKeyId: string | null;
}

/** With `DOKPLOY_SSH_KEY_ID`, Dokploy clones over SSH; otherwise from a public URL. */
export function requireGitSource(env: NodeJS.ProcessEnv): GitSource {
  const { repository, branch } = requireRepository(env, DOKPLOY_NAMES.label);
  const sshKeyId = blankToUndefined(env[DOKPLOY_SSH_KEY_ID]) ?? null;
  const url =
    sshKeyId === null
      ? gitRepositoryUrlForCreate(repository)
      : gitRepositoryForDeployKey(repository, DOKPLOY_SSH_KEY_ID);
  if (sshKeyId === null && !/^https?:\/\//i.test(url)) {
    throw new DeployPrerequisiteError(
      `The repository URL is not https://. Set ${DOKPLOY_SSH_KEY_ID} to the id of an SSH key in Dokploy, or give the https:// URL of a public repository.`,
    );
  }
  return { url, branch, sshKeyId };
}

/**
 * Values that Dokploy would change on their way to the container (ADR-0012): Compose expands
 * `${NAME}`, and Dokploy leaves no way to escape it. Names only in the message.
 */
export function rejectUnsafeValues(values: readonly EnvValue[]): void {
  const expanded = values.filter(({ value }) => value.includes("${")).map(({ name }) => name);
  if (expanded.length > 0) {
    throw new DeployPrerequisiteError(
      `The value of ${expanded.join(", ")} contains "\${", which Docker Compose would replace on Dokploy. Change the value and deploy again.`,
    );
  }
  // dotenv reads a carriage return as a line feed, so the value would not be the same.
  const returns = values.filter(({ value }) => value.includes("\r")).map(({ name }) => name);
  if (returns.length > 0) {
    throw new DeployPrerequisiteError(
      `The value of ${returns.join(", ")} contains a carriage return, which Dokploy would change. Use \\n line endings and deploy again.`,
    );
  }
}

/** ADR-0015. Only an explicit manifest ID can select a remote deployment server. */
export async function selectServer(client: DokployClient, id: string | null | undefined) {
  const cloud = await client.isCloud();
  const required = cloud || (await client.remoteServersOnly());
  if (id == null) {
    if (required) {
      const mode = cloud ? "Dokploy Cloud" : "This remote-only Dokploy instance";
      throw new DeployPrerequisiteError(
        `${mode} requires a server. Set target.dokploy.serverId in epsylon.yaml to the quoted ID of an existing active deployment server.`,
      );
    }
    return { serverId: null, cloud };
  }
  const server = await client.deploymentServer(id);
  if (server?.id !== id)
    throw new DeployPrerequisiteError(
      "Dokploy server.one did not return the requested server. Check target.dokploy.serverId and the key's access to this server.",
    );
  if (server.type !== "deploy")
    throw new DeployPrerequisiteError(
      "Choose a deployment server (serverType deploy) for target.dokploy.serverId in epsylon.yaml.",
    );
  if (server.status !== "active")
    throw new DeployPrerequisiteError(
      "The deployment server must be active. Check its status in Dokploy and target.dokploy.serverId before retrying.",
    );
  return { serverId: id, cloud };
}

/** The environment to create the application in: the one asked for, or the only project's default. */
export function selectEnvironment(
  environments: readonly DokployEnvironment[],
  override: string | undefined,
): string {
  const chosen = blankToUndefined(override);
  if (chosen !== undefined) {
    if (!environments.some(({ id }) => id === chosen)) {
      throw new DeployPrerequisiteError(
        `${DOKPLOY_ENVIRONMENT_ID} is not visible to this Dokploy API key.`,
      );
    }
    return chosen;
  }
  const defaults = environments.filter(({ isDefault }) => isDefault);
  const [only, ...others] = defaults.length > 0 ? defaults : environments;
  if (only === undefined) {
    throw new DeployPrerequisiteError(
      "The Dokploy API key can see no project. Create one in Dokploy, then deploy again.",
    );
  }
  if (others.length > 0) {
    const sample = [only, ...others]
      .slice(0, 5)
      .map(({ id, name, projectName }) => `${projectName} / ${name} (${id})`)
      .join(", ");
    throw new DeployPrerequisiteError(
      `The Dokploy API key can see ${others.length + 1} projects. Set ${DOKPLOY_ENVIRONMENT_ID} to choose one. Seen: ${sample}.`,
    );
  }
  return only.id;
}

/**
 * Dokploy accepts any text as a schedule and never runs an invalid one. This catches characters
 * that no cron field has; the caller checks that there are five fields.
 */
export function isCronExpression(schedule: string): boolean {
  return schedule.split(" ").every((field) => /^[\dA-Za-z*,/-]+$/.test(field));
}

/** Dokploy names containers after it: lowercase, digits and dashes, with room for its suffix. */
export function appNameFor(projectName: string): string {
  const slug = projectName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 50)
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "app" : slug;
}
