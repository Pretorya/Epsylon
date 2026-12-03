import { DeployFailedError, DeployPrerequisiteError } from "../errors.js";
import { coolifyApiRoot } from "./inputs.js";

export interface CoolifyResource {
  uuid: string;
  name: string;
}

export interface CoolifyServiceWrite {
  uuid: string;
  domains: readonly string[];
}

export interface CoolifyUrlBinding {
  name: string;
  url: string;
}

export interface CoolifyEnvBinding {
  key: string;
  value: string;
  is_shown_once: boolean;
}

/** Body for `POST /api/v1/services`. `type` is omitted: it conflicts with raw compose. */
export interface CoolifyCreateBody {
  name: string;
  project_uuid: string;
  server_uuid: string;
  environment_name?: string;
  environment_uuid?: string;
  docker_compose_raw: string;
  instant_deploy: boolean;
  urls: readonly CoolifyUrlBinding[];
}

/** Body for `PATCH /api/v1/services/{uuid}`. Omit `urls` to leave domains untouched. */
export interface CoolifyUpdateBody {
  name?: string;
  docker_compose_raw?: string;
  instant_deploy?: boolean;
  urls?: readonly CoolifyUrlBinding[];
}

export interface CoolifyClientOptions {
  apiUrl: string;
  token: string;
  fetch?: typeof fetch;
}

/**
 * Coolify v4 HTTP API. The product is v4; the path on that generation is `/api/v1`.
 * See `docs/spikes/coolify-api-v4.md`.
 */
export class CoolifyClient {
  readonly apiRoot: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: CoolifyClientOptions) {
    this.apiRoot = coolifyApiRoot(options.apiUrl);
    if (options.token.trim() === "") {
      throw new DeployPrerequisiteError("COOLIFY_TOKEN is not set.");
    }
    this.token = options.token.trim();
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  listProjects(): Promise<CoolifyResource[]> {
    return this.list("/projects", "project");
  }

  listServers(): Promise<CoolifyResource[]> {
    return this.list("/servers", "server");
  }

  createService(body: CoolifyCreateBody): Promise<CoolifyServiceWrite> {
    return this.send("POST", "/services", body).then(parseServiceWrite);
  }

  updateService(uuid: string, body: CoolifyUpdateBody): Promise<CoolifyServiceWrite> {
    return this.send("PATCH", servicePath(uuid), body).then(parseServiceWrite);
  }

  upsertEnvs(uuid: string, data: readonly CoolifyEnvBinding[]): Promise<void> {
    return this.send("PATCH", `${servicePath(uuid)}/envs/bulk`, { data }).then(() => undefined);
  }

  async getService(uuid: string): Promise<{ uuid: string }> {
    const body = await this.send("GET", servicePath(uuid));
    if (!isRecord(body) || typeof body.uuid !== "string" || body.uuid === "") {
      throw new DeployFailedError("Coolify did not return a service uuid.");
    }
    return { uuid: body.uuid };
  }

  private async list(path: string, noun: string): Promise<CoolifyResource[]> {
    const body = await this.send("GET", path);
    if (!Array.isArray(body)) {
      throw new DeployFailedError(`Coolify ${noun} list was not an array.`);
    }
    const items: CoolifyResource[] = [];
    for (const entry of body) {
      if (!isRecord(entry) || typeof entry.uuid !== "string" || entry.uuid === "") {
        throw new DeployFailedError(`Coolify ${noun} list entry has no uuid.`);
      }
      const name = typeof entry.name === "string" && entry.name !== "" ? entry.name : entry.uuid;
      items.push({ uuid: entry.uuid, name });
    }
    return items;
  }

  private async send(method: string, path: string, body?: unknown): Promise<unknown> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${this.token}`,
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.apiRoot}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "request failed";
      throw new DeployFailedError(
        `Could not reach the Coolify API at ${this.apiRoot}: ${redact(message, this.token)}`,
      );
    }
    const text = await response.text();
    if (response.status < 200 || response.status >= 300) {
      throw new DeployFailedError(formatApiError(response.status, text, this.token));
    }
    if (text.trim() === "") {
      return null;
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new DeployFailedError(`Coolify returned a non-JSON ${method} ${path} response.`);
    }
  }
}

function servicePath(uuid: string): string {
  return `/services/${encodeURIComponent(uuid)}`;
}

function parseServiceWrite(body: unknown): CoolifyServiceWrite {
  if (!isRecord(body) || typeof body.uuid !== "string" || body.uuid === "") {
    throw new DeployFailedError("Coolify did not return a service uuid.");
  }
  const domains = Array.isArray(body.domains)
    ? body.domains.filter((domain): domain is string => typeof domain === "string")
    : [];
  return { uuid: body.uuid, domains };
}

function formatApiError(status: number, text: string, token: string): string {
  let detail = text.trim();
  try {
    const parsed = JSON.parse(text) as unknown;
    if (isRecord(parsed) && typeof parsed.message === "string" && parsed.message !== "") {
      detail = parsed.message;
    }
  } catch {
    // Keep the raw body when Coolify did not return JSON.
  }
  if (detail.length > 500) {
    detail = `${detail.slice(0, 500)}…`;
  }
  if (detail === "") {
    detail = "request failed";
  }
  return `Coolify API ${status}: ${redact(detail, token)}`;
}

function redact(detail: string, token: string): string {
  const hidden = token === "" ? detail : detail.replaceAll(token, "[redacted]");
  return hidden.replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
