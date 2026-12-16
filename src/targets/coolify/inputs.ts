import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse } from "yaml";
import {
  COMPOSE_RELATIVE_PATH,
  DOCKERFILE_RELATIVE_PATH,
  kvUrlNames,
} from "../../generators/docker.js";
import { HOST_CREDENTIAL_VARIABLES } from "../../manifest/host.js";
import type { ManifestV1 } from "../../manifest/schema.js";
import { DeployPrerequisiteError } from "../errors.js";
import { connectionVariableNames, rejectSuppliedConnectionValues } from "../postgres.js";

/** Sent to Coolify as the application URL. Never written to the manifest. */
export const COOLIFY_DOMAIN = "COOLIFY_DOMAIN";

/** Public git repository Coolify clones. Not stored in the manifest. */
export const GIT_REPOSITORY_ENV = "EPSYLON_GIT_REPOSITORY";

/** Branch Coolify checks out. Not stored in the manifest. */
export const GIT_BRANCH_ENV = "EPSYLON_GIT_BRANCH";

/** Uuid of a private key already stored in Coolify (ADR-0007). Selects the deploy-key route. */
export const PRIVATE_KEY_ENV = "COOLIFY_PRIVATE_KEY_UUID";

/** Compose path inside the clone. Coolify resolves it from `base_directory` `/`. */
export const COOLIFY_COMPOSE_LOCATION = `/${COMPOSE_RELATIVE_PATH}`;

export interface ServiceEnv {
  key: string;
  value: string;
  is_shown_once: boolean;
}

export interface DeployFiles {
  composeYaml: string;
  serviceName: string;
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

/** Manifest `apiUrl` wins. `COOLIFY_URL` is the fallback when the manifest value is null. */
export function resolveApiUrl(manifestUrl: string | null, envUrl: string | undefined): string {
  if (manifestUrl !== null && manifestUrl !== "") {
    return manifestUrl;
  }
  if (envUrl !== undefined && envUrl.trim() !== "") {
    return envUrl.trim();
  }
  throw new DeployPrerequisiteError(
    "Set target.coolify.apiUrl or COOLIFY_URL. The manifest value wins when both are set.",
  );
}

/**
 * `deploy` sends the API token and the application's secrets to this URL. Over plain http to
 * another machine they cross the network unencrypted. `null` for https and for this machine.
 */
export function plainHttpWarning(apiUrl: string): string | null {
  const url = URL.canParse(apiUrl) ? new URL(apiUrl) : null;
  if (url?.protocol !== "http:" || /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(url.hostname)) {
    return null;
  }
  return `the Coolify URL ${url.origin} is not encrypted: the API token and the application's secrets are sent in clear text. Set an https:// URL in Coolify (Settings) and in COOLIFY_URL or target.coolify.apiUrl, then replace the token.`;
}

export function requireToken(env: NodeJS.ProcessEnv): string {
  const token = env.COOLIFY_TOKEN;
  if (token === undefined || token.trim() === "") {
    throw new DeployPrerequisiteError("COOLIFY_TOKEN is not set.");
  }
  return token.trim();
}

/** Force `https://`. Coolify's proxy terminates TLS for that URL. A path is rejected. */
export function publicHttpsUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes("://")) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new DeployPrerequisiteError("COOLIFY_DOMAIN is not a valid hostname.");
    }
    if (url.username !== "" || url.password !== "") {
      throw new DeployPrerequisiteError("COOLIFY_DOMAIN must not include credentials.");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new DeployPrerequisiteError("COOLIFY_DOMAIN must be a hostname or an http(s) URL.");
    }
    const hasPath =
      (url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "";
    if (hasPath) {
      throw new DeployPrerequisiteError("COOLIFY_DOMAIN must be a hostname, without a path.");
    }
    if (url.host === "") {
      throw new DeployPrerequisiteError("COOLIFY_DOMAIN is not a valid hostname.");
    }
    return `https://${url.host}`;
  }
  if (
    trimmed === "" ||
    trimmed.includes("/") ||
    trimmed.includes(" ") ||
    trimmed.includes("@") ||
    trimmed.includes("?")
  ) {
    throw new DeployPrerequisiteError("COOLIFY_DOMAIN must be a hostname, without a path.");
  }
  return `https://${trimmed}`;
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
  const repository = blankToUndefined(env[GIT_REPOSITORY_ENV]);
  const branch = blankToUndefined(env[GIT_BRANCH_ENV]);
  const missing = [
    repository === undefined ? GIT_REPOSITORY_ENV : undefined,
    branch === undefined ? GIT_BRANCH_ENV : undefined,
  ].filter((name): name is string => name !== undefined);
  if (missing.length > 0 || repository === undefined || branch === undefined) {
    throw new DeployPrerequisiteError(
      `Set ${missing.join(" and ")}. Coolify clones this repository to build the application.`,
    );
  }
  const privateKeyUuid = blankToUndefined(env[PRIVATE_KEY_ENV]);
  if (privateKeyUuid !== undefined) {
    const ssh = gitRepositoryForDeployKey(repository);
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
 * SSH clone URL for the deploy-key route (ADR-0007). SSH forms pass through; a github.com HTTPS
 * URL or a bare `owner/repo` becomes `git@github.com:owner/repo.git`. HTTPS on another host is
 * refused: Epsylon does not guess that host's SSH user or port.
 */
export function gitRepositoryForDeployKey(repository: string): string {
  const normalized = normalizeGitRepository(repository);
  if (/^[A-Za-z0-9._-]+@[^:/\s]+:\S+$/.test(normalized) || normalized.startsWith("ssh://")) {
    return normalized;
  }
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(normalized)) {
    return `git@github.com:${normalized.replace(/\.git$/i, "")}.git`;
  }
  let url: URL | undefined;
  try {
    url = new URL(normalized);
  } catch {
    url = undefined;
  }
  if (url !== undefined && url.hostname.toLowerCase() === "github.com") {
    const slug = url.pathname
      .replace(/^\/+/, "")
      .replace(/\/+$/, "")
      .replace(/\.git$/i, "");
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug)) {
      return `git@github.com:${slug}.git`;
    }
  }
  throw new DeployPrerequisiteError(
    `With ${PRIVATE_KEY_ENV}, set ${GIT_REPOSITORY_ENV} to the SSH clone URL (for example git@host:owner/repo.git). Epsylon converts only github.com HTTPS URLs.`,
  );
}

/** A clone URL for create. A bare `owner/repo` is read as a github.com repository. */
export function gitRepositoryUrlForCreate(repository: string): string {
  const normalized = normalizeGitRepository(repository);
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(normalized)) {
    return `https://github.com/${normalized}`;
  }
  return normalized;
}

/** Strip a duplicated `https://github.com/` prefix sometimes pasted twice into env vars. */
export function normalizeGitRepository(repository: string): string {
  const trimmed = repository.trim();
  const duplicated = /^https:\/\/github\.com\/(https:\/\/github\.com\/.+)$/i.exec(trimmed);
  if (duplicated?.[1] !== undefined) {
    return duplicated[1];
  }
  return trimmed;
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

export function requirePublicUrl(env: NodeJS.ProcessEnv): string {
  const raw = env[COOLIFY_DOMAIN];
  if (raw === undefined || raw.trim() === "") {
    throw new DeployPrerequisiteError(
      "Set COOLIFY_DOMAIN to the public hostname. Deploy attaches an https:// URL on the Coolify proxy.",
    );
  }
  return publicHttpsUrl(raw);
}

export function readDeployFiles(cwd: string): DeployFiles {
  const root = resolve(cwd);
  const composePath = join(root, COMPOSE_RELATIVE_PATH);
  const dockerPath = join(root, DOCKERFILE_RELATIVE_PATH);
  if (!existsSync(composePath)) {
    throw new DeployPrerequisiteError(
      `${displayPath(composePath)} was not found. Run epsylon plan first.`,
    );
  }
  if (!existsSync(dockerPath)) {
    throw new DeployPrerequisiteError(
      `${displayPath(dockerPath)} was not found. Run epsylon plan first.`,
    );
  }
  const composeYaml = readFileSync(composePath, "utf8");
  if (composeYaml.trim() === "") {
    throw new DeployPrerequisiteError(`${displayPath(composePath)} is empty.`);
  }
  const serviceName = appServiceName(composeYaml);
  requireRepositoryBuildContext(composeYaml, serviceName);
  return { composeYaml, serviceName };
}

/**
 * Values come from the process environment. Secret names are marked `is_shown_once`.
 * The hosts' API credentials are never copied onto the service.
 * With Postgres, the connection variables are `deploy`'s to set (ADR-0011): they are left out
 * here, and a value for one of them in the environment stops the deploy.
 */
export function collectServiceEnv(manifest: ManifestV1, env: NodeJS.ProcessEnv): ServiceEnv[] {
  const missing: string[] = [];
  const items: ServiceEnv[] = [];
  const managed = new Set<string>();
  if (manifest.database.postgres.detected) {
    rejectSuppliedConnectionValues(manifest, env, "Coolify");
    for (const name of connectionVariableNames(manifest)) {
      managed.add(name);
    }
  }
  // The generated Compose file points these at the Valkey service (#141).
  const kvSupplied = kvUrlNames(manifest).filter((name) => {
    managed.add(name);
    return filledValue(env[name]);
  });
  if (kvSupplied.length > 0) {
    throw new DeployPrerequisiteError(
      `${kvSupplied.join(", ")} ${kvSupplied.length === 1 ? "is" : "are"} set in the environment, but the generated Compose file points ${kvSupplied.length === 1 ? "it" : "them"} at its Valkey service. Unset ${kvSupplied.length === 1 ? "it" : "them"} and deploy again.`,
    );
  }

  for (const variable of manifest.environment.variables) {
    if (HOST_CREDENTIAL_VARIABLES.includes(variable.name) || managed.has(variable.name)) {
      continue;
    }
    const value = env[variable.name];
    if (value === undefined || value === "") {
      if (variable.required) {
        missing.push(variable.name);
      }
      continue;
    }
    items.push({ key: variable.name, value, is_shown_once: variable.secret });
  }

  if (missing.length > 0) {
    throw new DeployPrerequisiteError(
      `Missing required environment values: ${missing.join(", ")}. Set them in the process environment. epsylon.yaml stores names only.`,
    );
  }
  return items;
}

function filledValue(value: string | undefined): boolean {
  return value !== undefined && value !== "";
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

/** True when Coolify already reports the hostname we are about to attach. */
export function domainAlreadyAttached(domains: readonly string[], desired: string): boolean {
  let wanted: string;
  try {
    wanted = new URL(desired).host.toLowerCase();
  } catch {
    return false;
  }
  return domains.some((domain) => hostOf(domain) === wanted);
}

export function blankToUndefined(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function hostOf(domain: string): string | undefined {
  const value = domain.trim();
  if (value === "") {
    return undefined;
  }
  try {
    const url = value.includes("://") ? new URL(value) : new URL(`https://${value}`);
    return url.host.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Coolify resolves `build.context` from the repository root. `..` points outside
 * the clone and the deployment stops before the image build.
 */
function requireRepositoryBuildContext(composeYaml: string, serviceName: string): void {
  const service = composeService(composeYaml, serviceName);
  const build = service.build;
  const context = typeof build === "string" ? build : isRecord(build) ? build.context : undefined;
  if (context !== ".") {
    throw new DeployPrerequisiteError(
      `Build context for ${serviceName} must be "." so Coolify builds inside the cloned repository. Run epsylon plan again.`,
    );
  }
}

function composeService(composeYaml: string, serviceName: string): Record<string, unknown> {
  let document: unknown;
  try {
    document = parse(composeYaml);
  } catch {
    throw new DeployPrerequisiteError(".epsylon/docker-compose.yml is not valid YAML.");
  }
  if (!isRecord(document) || !isRecord(document.services)) {
    throw new DeployPrerequisiteError(".epsylon/docker-compose.yml has no services.");
  }
  const service = document.services[serviceName];
  if (!isRecord(service)) {
    throw new DeployPrerequisiteError(".epsylon/docker-compose.yml has no application service.");
  }
  return service;
}

function appServiceName(composeYaml: string): string {
  let document: unknown;
  try {
    document = parse(composeYaml);
  } catch {
    throw new DeployPrerequisiteError(".epsylon/docker-compose.yml is not valid YAML.");
  }
  if (!isRecord(document) || !isRecord(document.services)) {
    throw new DeployPrerequisiteError(".epsylon/docker-compose.yml has no services.");
  }
  const services = document.services;
  const names = Object.keys(services);
  const withBuild = names.find((name) => {
    const service = services[name];
    return isRecord(service) && Object.hasOwn(service, "build");
  });
  const chosen = withBuild ?? names.find((name) => name !== "postgres");
  if (chosen === undefined) {
    throw new DeployPrerequisiteError(".epsylon/docker-compose.yml has no application service.");
  }
  return chosen;
}

function displayPath(filePath: string): string {
  const fromCwd = relative(process.cwd(), filePath);
  if (fromCwd.startsWith("..") || isAbsolute(fromCwd)) {
    return filePath;
  }
  return fromCwd.split(sep).join("/");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
