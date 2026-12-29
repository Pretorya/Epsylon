import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse } from "yaml";
import {
  buildContext,
  COMPOSE_RELATIVE_PATH,
  DOCKERFILE_RELATIVE_PATH,
  directUrlFallback,
  kvUrlNames,
  repositoryPath,
} from "../generators/docker.js";
import { applicationVariables, DIRECT_URL_NAMES } from "../manifest/environment.js";
import { manifestHost } from "../manifest/host.js";
import type { ManifestV1 } from "../manifest/schema.js";
import { DeployPrerequisiteError } from "./errors.js";
import { connectionVariableNames, rejectSuppliedConnectionValues } from "./postgres.js";

/** What `deploy` reads before it calls a host, the same for every host. */

/** Git repository the host clones. Not stored in the manifest. */
export const GIT_REPOSITORY_ENV = "EPSYLON_GIT_REPOSITORY";

/** Branch the host checks out. Not stored in the manifest. */
export const GIT_BRANCH_ENV = "EPSYLON_GIT_BRANCH";

/** How a host names its settings, for reading them and for messages. */
export interface HostNames {
  /** Such as `Coolify`. */
  label: string;
  /** Path of the API URL in `epsylon.yaml`. */
  urlField: string;
  urlEnv: string;
  domainEnv: string;
}

/** A value for one of the manifest's variables. */
export interface EnvValue {
  name: string;
  value: string;
  secret: boolean;
}

export interface DeployFiles {
  composeYaml: string;
  serviceName: string;
}

/** Manifest `apiUrl` wins. The host's variable is the fallback when the manifest value is null. */
export function resolveApiUrl(
  manifestUrl: string | null,
  envUrl: string | undefined,
  names: HostNames,
): string {
  if (manifestUrl !== null && manifestUrl !== "") {
    return manifestUrl;
  }
  if (envUrl !== undefined && envUrl.trim() !== "") {
    return envUrl.trim();
  }
  throw new DeployPrerequisiteError(
    `Set ${names.urlField} or ${names.urlEnv}. The manifest value wins when both are set.`,
  );
}

/**
 * `deploy` sends the API token and the application's secrets to this URL. Over plain http to
 * another machine they cross the network unencrypted. `null` for https and for this machine.
 */
export function plainHttpWarning(apiUrl: string, names: HostNames): string | null {
  const url = URL.canParse(apiUrl) ? new URL(apiUrl) : null;
  if (url?.protocol !== "http:" || /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(url.hostname)) {
    return null;
  }
  return `the ${names.label} URL ${url.origin} is not encrypted: the API token and the application's secrets are sent in clear text. Set an https:// URL in ${names.label} (Settings) and in ${names.urlEnv} or ${names.urlField}, then replace the token.`;
}

/** The repository and branch to clone. Throws when one is missing. */
export function requireRepository(
  env: NodeJS.ProcessEnv,
  hostLabel: string,
): { repository: string; branch: string } {
  const repository = blankToUndefined(env[GIT_REPOSITORY_ENV]);
  const branch = blankToUndefined(env[GIT_BRANCH_ENV]);
  if (repository === undefined || branch === undefined) {
    const missing = [
      ...(repository === undefined ? [GIT_REPOSITORY_ENV] : []),
      ...(branch === undefined ? [GIT_BRANCH_ENV] : []),
    ];
    throw new DeployPrerequisiteError(
      `Set ${missing.join(" and ")}. ${hostLabel} clones this repository to build the application.`,
    );
  }
  return { repository, branch };
}

/** Force `https://`. The host's proxy terminates TLS for that URL. A path is rejected. */
export function publicHttpsUrl(raw: string, domainEnv: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes("://")) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new DeployPrerequisiteError(`${domainEnv} is not a valid hostname.`);
    }
    if (url.username !== "" || url.password !== "") {
      throw new DeployPrerequisiteError(`${domainEnv} must not include credentials.`);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new DeployPrerequisiteError(`${domainEnv} must be a hostname or an http(s) URL.`);
    }
    const hasPath =
      (url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "";
    if (hasPath) {
      throw new DeployPrerequisiteError(`${domainEnv} must be a hostname, without a path.`);
    }
    if (url.host === "") {
      throw new DeployPrerequisiteError(`${domainEnv} is not a valid hostname.`);
    }
    return `https://${url.host}`;
  }
  if (
    trimmed === "" ||
    trimmed.includes("/") ||
    trimmed.includes("@") ||
    /[?#\\\s]/.test(trimmed)
  ) {
    throw new DeployPrerequisiteError(`${domainEnv} must be a hostname, without a path.`);
  }
  try {
    return `https://${new URL(`https://${trimmed}`).host}`;
  } catch {
    throw new DeployPrerequisiteError(`${domainEnv} is not a valid hostname.`);
  }
}

/**
 * SSH clone URL for the deploy-key route (ADR-0007). SSH forms pass through; a github.com HTTPS
 * URL or a bare `owner/repo` becomes `git@github.com:owner/repo.git`. HTTPS on another host is
 * refused: Epsylon does not guess that host's SSH user or port.
 */
export function gitRepositoryForDeployKey(repository: string, keyEnv: string): string {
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
    `With ${keyEnv}, set ${GIT_REPOSITORY_ENV} to the SSH clone URL (for example git@host:owner/repo.git). Epsylon converts only github.com HTTPS URLs.`,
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

export function requirePublicUrl(env: NodeJS.ProcessEnv, names: HostNames): string {
  const raw = env[names.domainEnv];
  if (raw === undefined || raw.trim() === "") {
    throw new DeployPrerequisiteError(
      `Set ${names.domainEnv} to the public hostname. Deploy attaches an https:// URL on the ${names.label} proxy.`,
    );
  }
  return publicHttpsUrl(raw, names.domainEnv);
}

export function readDeployFiles(cwd: string, manifest: ManifestV1): DeployFiles {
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
  requireBuildContext(composeYaml, serviceName, manifest);
  return { composeYaml, serviceName };
}

/**
 * Values come from the process environment.
 * The hosts' API credentials are never copied onto the service.
 * With Postgres, the connection variables are `deploy`'s to set (ADR-0011): they are left out
 * here, and a value for one of them in the environment stops the deploy.
 */
export function collectEnvValues(
  manifest: ManifestV1,
  env: NodeJS.ProcessEnv,
  hostLabel: string,
): EnvValue[] {
  const missing: string[] = [];
  const items: EnvValue[] = [];
  const managed = new Set<string>();
  if (manifest.database.postgres.detected) {
    rejectSuppliedConnectionValues(manifest, env, hostLabel);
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

  for (const variable of applicationVariables(manifest)) {
    if (managed.has(variable.name)) {
      continue;
    }
    const value = env[variable.name];
    if (value === undefined || value === "") {
      if (variable.required || variable.build) {
        missing.push(variable.name);
      }
      continue;
    }
    items.push({ name: variable.name, value, secret: variable.secret || variable.build === true });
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

/** True when the host already reports the hostname we are about to attach. */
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

/** Each host resolves `build.context` from another directory: a file for the other one cannot build. */
function requireBuildContext(composeYaml: string, serviceName: string, manifest: ManifestV1): void {
  const expected = buildContext(manifest);
  const hostLabel = manifestHost(manifest).label;
  const service = composeService(composeYaml, serviceName);
  const build = service.build;
  const context = typeof build === "string" ? build : isRecord(build) ? build.context : undefined;
  if (context !== expected) {
    throw new DeployPrerequisiteError(
      `Build context for ${serviceName} must be "${expected}" so ${hostLabel} builds inside the cloned repository. Run epsylon plan again.`,
    );
  }
  if (manifest.project.root !== ".") {
    const path = repositoryPath(manifest, DOCKERFILE_RELATIVE_PATH);
    if (!isRecord(build) || build.dockerfile !== path) {
      throw new DeployPrerequisiteError(
        `The workspace Dockerfile must be "${path}". Run epsylon plan again.`,
      );
    }
  }
}

/** Names backed by the generated fallback, never the values in the Compose file. */
export function directUrlFallbacks(composeYaml: string, serviceName: string): string[] {
  const environment = composeService(composeYaml, serviceName).environment;
  if (!isRecord(environment)) return [];
  return [...DIRECT_URL_NAMES].filter((name) => environment[name] === directUrlFallback(name));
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
