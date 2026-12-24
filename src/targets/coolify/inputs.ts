import { COMPOSE_RELATIVE_PATH } from "../../generators/docker.js";
import type { ManifestV1 } from "../../manifest/schema.js";
import { DeployPrerequisiteError } from "../errors.js";
import {
  blankToUndefined,
  collectEnvValues,
  gitRepositoryForDeployKey,
  gitRepositoryUrlForCreate,
  type HostNames,
  normalizeGitRepository,
  requireRepository,
} from "../inputs.js";

/** Sent to Coolify as the application URL. Never written to the manifest. */
export const COOLIFY_DOMAIN = "COOLIFY_DOMAIN";

/** Uuid of a private key already stored in Coolify (ADR-0007). Selects the deploy-key route. */
export const PRIVATE_KEY_ENV = "COOLIFY_PRIVATE_KEY_UUID";

/** Compose path inside the clone. Coolify resolves it from `base_directory` `/`. */
export const COOLIFY_COMPOSE_LOCATION = `/${COMPOSE_RELATIVE_PATH}`;

export const COOLIFY_NAMES: HostNames = {
  label: "Coolify",
  urlField: "target.coolify.apiUrl",
  urlEnv: "COOLIFY_URL",
  domainEnv: COOLIFY_DOMAIN,
};

export interface ServiceEnv {
  key: string;
  value: string;
  is_shown_once: boolean;
  is_buildtime?: boolean;
}

/** `{origin}/api/v1`. A URL that already ends in `/api/v1` is left alone. */
export function coolifyApiRoot(apiUrl: string): string {
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    throw new DeployPrerequisiteError("Coolify API URL is not a valid URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new DeployPrerequisiteError("Coolify API URL must be http or https.");
  }
  if (url.username !== "" || url.password !== "") {
    throw new DeployPrerequisiteError("Coolify API URL must not include credentials.");
  }
  const path = url.pathname.replace(/\/+$/, "");
  if (path === "/api/v1" || path.endsWith("/api/v1")) {
    url.pathname = path;
  } else if (path === "") {
    url.pathname = "/api/v1";
  } else {
    url.pathname = `${path}/api/v1`;
  }
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

export function requireToken(env: NodeJS.ProcessEnv): string {
  const token = env.COOLIFY_TOKEN;
  if (token === undefined || token.trim() === "") {
    throw new DeployPrerequisiteError("COOLIFY_TOKEN is not set.");
  }
  return token.trim();
}

/**
 * Public route: `createRepository` goes to `POST /applications/public`, which accepts only a URL
 * and turns a github.com URL into `owner/repo` itself. `repository` goes to
 * `PATCH /applications/{uuid}`, which stores the value as given, so a github.com URL must already
 * be `owner/repo` there.
 *
 * Deploy-key route (`COOLIFY_PRIVATE_KEY_UUID` set, ADR-0007): Coolify clones over SSH and stores
 * the value as given, so both fields carry the SSH form.
 */
export function requireGitSource(env: NodeJS.ProcessEnv): {
  repository: string;
  createRepository: string;
  branch: string;
  privateKeyUuid: string | undefined;
} {
  const { repository, branch } = requireRepository(env, "Coolify");
  const privateKeyUuid = blankToUndefined(env[PRIVATE_KEY_ENV]);
  if (privateKeyUuid !== undefined) {
    const ssh = gitRepositoryForDeployKey(repository, PRIVATE_KEY_ENV);
    return { repository: ssh, createRepository: ssh, branch, privateKeyUuid };
  }
  return {
    repository: gitRepositoryForCoolify(repository),
    createRepository: gitRepositoryUrlForCreate(repository),
    branch,
    privateKeyUuid: undefined,
  };
}

/**
 * Public GitHub apps on Coolify store `owner/repo` and prepend `https://github.com/` when cloning.
 * A full HTTPS URL in `git_repository` is cloned as `https://github.com/https://github.com/...`.
 */
export function gitRepositoryForCoolify(repository: string): string {
  const normalized = normalizeGitRepository(repository);
  try {
    const url = new URL(normalized);
    if (url.hostname.toLowerCase() === "github.com") {
      const slug = url.pathname.replace(/^\/+/, "").replace(/\.git$/i, "");
      if (slug.includes("/")) {
        return slug;
      }
    }
  } catch {
    // owner/repo without a scheme
  }
  return normalized.replace(/\.git$/i, "");
}

/** {@link collectEnvValues} as Coolify takes them: secrets are marked `is_shown_once`. */
export function collectServiceEnv(manifest: ManifestV1, env: NodeJS.ProcessEnv): ServiceEnv[] {
  return collectEnvValues(manifest, env, "Coolify").map(({ name, value, secret }) => ({
    key: name,
    value,
    is_shown_once: secret,
  }));
}

export function selectUuid(
  items: readonly { uuid: string; name: string }[],
  override: string | undefined,
  noun: string,
  envName: string,
): string {
  const chosen = override?.trim();
  if (chosen !== undefined && chosen !== "") {
    if (items.length > 0 && !items.some((item) => item.uuid === chosen)) {
      throw new DeployPrerequisiteError(`${envName} is not visible to this Coolify token.`);
    }
    return chosen;
  }
  if (items.length === 1) {
    const only = items[0];
    if (only === undefined) {
      throw new DeployPrerequisiteError(`The Coolify token can see no ${noun}.`);
    }
    return only.uuid;
  }
  if (items.length === 0) {
    throw new DeployPrerequisiteError(
      `The Coolify token can see no ${noun}. Create one in Coolify, or set ${envName}.`,
    );
  }
  const sample = items
    .slice(0, 5)
    .map((item) => `${item.name} (${item.uuid})`)
    .join(", ");
  throw new DeployPrerequisiteError(
    `The Coolify token can see ${items.length} ${noun}s. Set ${envName} to choose one. Seen: ${sample}.`,
  );
}
