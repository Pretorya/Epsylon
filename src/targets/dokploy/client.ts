import { DeployFailedError, DeployPrerequisiteError } from "../errors.js";
import { dokployApiRoot } from "./inputs.js";

/** An environment of a project: where an application is created. */
export interface DokployEnvironment {
  id: string;
  name: string;
  isDefault: boolean;
  projectName: string;
}

/** Fields Epsylon reads from `compose.one`. `env` holds secrets: never print or log it. */
export interface DokployCompose {
  id: string;
  appName: string;
  env: string;
  createEnvFile: boolean;
  /** Set when the application runs on a remote server. */
  serverId: string | null;
}

export interface DokployDomain {
  host: string;
  https: boolean;
  enabled: boolean;
  serviceName: string | null;
}

/** An entry of `overview.domains`: every hostname the API key can see. */
export interface DokployDomainOwner {
  host: string;
  ownerId: string;
  ownerName: string;
  projectName: string;
}

export interface DokployDeployment {
  id: string;
  title: string;
  status: string;
  createdAt: string | null;
}

export interface DokployClientOptions {
  apiUrl: string;
  apiKey: string;
  fetch?: typeof fetch;
  /** How `GET` requests retry a network error or a 5xx. Writes are never retried. */
  readRetry?: { attempts: number; delayMs: number };
}

const DEFAULT_READ_RETRY = { attempts: 3, delayMs: 1000 };

/** An error answer. The message keeps Dokploy's own text, without the API key. */
export class DokployApiError extends DeployFailedError {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Dokploy's REST API: one route per procedure under `/api`, checked on v0.31.12
 * (`docs/spikes/dokploy-api.md`). `destination.*` is never called: it returns the S3 secret key.
 */
export class DokployClient {
  readonly apiRoot: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly readRetry: { attempts: number; delayMs: number };

  constructor(options: DokployClientOptions) {
    this.apiRoot = dokployApiRoot(options.apiUrl);
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.readRetry = options.readRetry ?? DEFAULT_READ_RETRY;
  }

  async isCloud(): Promise<boolean> {
    return (await this.get("settings.isCloud")) === true;
  }

  async listEnvironments(): Promise<DokployEnvironment[]> {
    const projects = records(await this.get("project.all"), "project list");
    return projects.flatMap((project) =>
      (Array.isArray(project.environments) ? project.environments : [])
        .filter(isRecord)
        .flatMap((environment) => {
          const id = text(environment.environmentId);
          return id === null
            ? []
            : [
                {
                  id,
                  name: text(environment.name) ?? id,
                  isDefault: environment.isDefault === true,
                  projectName: text(project.name) ?? "unnamed project",
                },
              ];
        }),
    );
  }

  /** `null` when Dokploy answers 404. */
  async findCompose(id: string): Promise<DokployCompose | null> {
    let body: unknown;
    try {
      body = await this.get("compose.one", { composeId: id });
    } catch (error) {
      if (error instanceof DokployApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
    return parseCompose(body);
  }

  async createCompose(input: {
    name: string;
    appName: string;
    environmentId: string;
  }): Promise<DokployCompose> {
    return parseCompose(
      await this.post("compose.create", {
        ...input,
        composeType: "docker-compose",
        sourceType: "git",
      }),
    );
  }

  async updateCompose(
    id: string,
    fields: {
      name: string;
      customGitUrl: string;
      customGitBranch: string;
      customGitSSHKeyId: string | null;
      composePath: string;
    },
  ): Promise<void> {
    await this.post("compose.update", {
      composeId: id,
      sourceType: "git",
      composeType: "docker-compose",
      ...fields,
    });
  }

  /** Replaces the whole text: merge first (`env-text.ts`). */
  async saveEnvironment(id: string, env: string): Promise<void> {
    await this.post("compose.saveEnvironment", { composeId: id, env, createEnvFile: true });
  }

  async listDomains(composeId: string): Promise<DokployDomain[]> {
    const body = await this.get("domain.byComposeId", { composeId });
    return records(body, "domain list").flatMap((entry) => {
      const host = text(entry.host);
      return host === null
        ? []
        : [
            {
              host,
              https: entry.https === true,
              enabled: entry.enabled !== false,
              serviceName: text(entry.serviceName),
            },
          ];
    });
  }

  async listAllDomains(): Promise<DokployDomainOwner[]> {
    return records(await this.get("overview.domains"), "domain list").flatMap((entry) => {
      const host = text(entry.host);
      const ownerId = text(entry.serviceOwnerId);
      return host === null || ownerId === null
        ? []
        : [
            {
              host,
              ownerId,
              ownerName: text(entry.serviceName) ?? ownerId,
              projectName: text(entry.projectName) ?? "unknown project",
            },
          ];
    });
  }

  async createDomain(input: {
    composeId: string;
    serviceName: string;
    host: string;
    port: number;
  }): Promise<void> {
    await this.post("domain.create", {
      ...input,
      domainType: "compose",
      https: true,
      certificateType: "letsencrypt",
    });
  }

  /** Queues a deployment. Dokploy does not return its id. */
  async deployCompose(id: string, title: string): Promise<void> {
    await this.post("compose.deploy", { composeId: id, title });
  }

  /** Newest first. Dokploy keeps the last ten. */
  async listDeployments(composeId: string): Promise<DokployDeployment[]> {
    const body = await this.get("deployment.allByCompose", { composeId });
    return records(body, "deployment list").flatMap((entry) => {
      const id = text(entry.deploymentId);
      const status = text(entry.status);
      return id === null || status === null
        ? []
        : [{ id, status, title: text(entry.title) ?? "", createdAt: text(entry.createdAt) }];
    });
  }

  private async get(procedure: string, query: Record<string, string> = {}): Promise<unknown> {
    const search = new URLSearchParams(query).toString();
    const path = search === "" ? procedure : `${procedure}?${search}`;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.sendOnce("GET", procedure, path);
      } catch (error) {
        if (!(error instanceof TransientApiError)) {
          throw error;
        }
        if (attempt >= this.readRetry.attempts) {
          const suffix = attempt > 1 ? ` (after ${attempt} attempts)` : "";
          throw new DeployFailedError(`${error.message}${suffix}`);
        }
        await new Promise((resolve) => setTimeout(resolve, this.readRetry.delayMs * attempt));
      }
    }
  }

  private async post(procedure: string, body: Record<string, unknown>): Promise<unknown> {
    try {
      return await this.sendOnce("POST", procedure, procedure, body);
    } catch (error) {
      throw error instanceof TransientApiError ? new DeployFailedError(error.message) : error;
    }
  }

  private async sendOnce(
    method: "GET" | "POST",
    procedure: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.apiRoot}/${path}`, {
        method,
        headers: {
          Accept: "application/json",
          "x-api-key": this.apiKey,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "request failed";
      throw new TransientApiError(
        `Could not reach the Dokploy API at ${this.apiRoot}: ${this.redact(message)}`,
      );
    }
    const answer = await response.text();
    if (response.status < 200 || response.status >= 300) {
      throw this.apiError(response.status, procedure, answer);
    }
    if (answer.trim() === "") {
      return null;
    }
    try {
      return JSON.parse(answer) as unknown;
    } catch {
      throw new DeployFailedError(
        `${this.apiRoot}/${procedure} did not answer JSON. Check that the URL is a Dokploy instance.`,
      );
    }
  }

  private apiError(status: number, procedure: string, answer: string): Error {
    const { code, message, fields } = parseError(answer);
    // Dokploy also says UNAUTHORIZED when it only deploys to remote servers; that one has a code.
    if (status === 401 && code !== "UNAUTHORIZED") {
      return new DeployPrerequisiteError(
        "Dokploy refused DOKPLOY_API_KEY. Create a key in Dokploy (Settings, Profile) for this instance.",
      );
    }
    const detail = this.redact(message ?? "no message");
    const invalid = fields.length === 0 ? "" : ` (${fields.join(", ")})`;
    const full = `Dokploy API ${status} on ${procedure}: ${detail}${invalid}`;
    return status >= 500 ? new TransientApiError(full) : new DokployApiError(status, full);
  }

  private redact(message: string): string {
    return this.apiKey === "" ? message : message.replaceAll(this.apiKey, "[redacted]");
  }
}

/** A network error or a 5xx: retried on reads, then rethrown as `DeployFailedError`. */
class TransientApiError extends Error {}

function parseCompose(body: unknown): DokployCompose {
  const id = isRecord(body) ? text(body.composeId) : null;
  const appName = isRecord(body) ? text(body.appName) : null;
  if (!isRecord(body) || id === null || appName === null) {
    throw new DeployFailedError("Dokploy returned no Compose application.");
  }
  return {
    id,
    appName,
    env: typeof body.env === "string" ? body.env : "",
    createEnvFile: body.createEnvFile !== false,
    serverId: text(body.serverId),
  };
}

/** Field names only: a validation error could otherwise repeat a value that was sent. */
function parseError(answer: string): {
  code: string | null;
  message: string | null;
  fields: string[];
} {
  let body: unknown;
  try {
    body = JSON.parse(answer);
  } catch {
    return { code: null, message: null, fields: [] };
  }
  if (!isRecord(body)) {
    return { code: null, message: null, fields: [] };
  }
  const zodError = isRecord(body.data) ? body.data.zodError : undefined;
  const fieldErrors = isRecord(zodError) ? zodError.fieldErrors : undefined;
  return {
    code: text(body.code),
    message: text(body.message),
    fields: isRecord(fieldErrors) ? Object.keys(fieldErrors) : [],
  };
}

function records(body: unknown, noun: string): Record<string, unknown>[] {
  if (!Array.isArray(body)) {
    throw new DeployFailedError(`Dokploy returned no ${noun}.`);
  }
  return body.filter(isRecord);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
