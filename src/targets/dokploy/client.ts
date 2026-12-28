import { imageMajor } from "../../manifest/postgres.js";
import { dokployIdSchema } from "../../manifest/schema.js";
import { DeployFailedError, DeployPrerequisiteError } from "../errors.js";
import {
  type Diagnostic,
  diagnoseLogs,
  failureHint,
  networkReason,
  startupDiagnostic,
} from "../failures.js";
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
  environmentId: string | null;
  /** null is an explicit local placement. undefined is unverifiable. */
  serverId: string | null | undefined;
}

/** A backup schedule of a database. Its destination comes without keys there. */
export interface DokployBackup {
  id: string;
  destinationId: string;
  schedule: string;
  enabled: boolean;
  keepLatestCount: number | null;
  database: string;
  prefix: string;
  serviceName: string | null;
  /** Not read, but `backup.update` refuses a body without it. */
  metadata: unknown;
}

/** A scheduled command in one service of an application. */
export interface DokploySchedule {
  id: string;
  name: string;
  cronExpression: string;
  command: string;
  serviceName: string | null;
  shellType: string;
  /** `null` is UTC. */
  timezone: string | null;
  enabled: boolean;
  /** Newest first. Dokploy keeps the last ten. */
  runs: DokployDeployment[];
}

/** Fields Epsylon reads from `postgres.one`. `password` is secret: never print or log it. */
export interface DokployPostgres {
  major: number | null;
  id: string;
  name: string;
  /** Its hostname on Dokploy's network. */
  appName: string;
  password: string;
  /** `idle`, `running`, `done` or `error`. */
  status: string | null;
  externalPort: number | null;
  environmentId: string | null;
  serverId: string | null | undefined;
  /** null means postgres.one did not expose a list. Never infer that no job exists. */
  backups: DokployBackup[] | null;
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

/** Keep operation and status. Response bodies may contain environment values or keys. */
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
    const cloud = await this.selectionRead("settings.isCloud");
    if (typeof cloud !== "boolean")
      throw new DeployPrerequisiteError(
        "Dokploy settings.isCloud returned no boolean. Check the API URL and Dokploy version.",
      );
    return cloud;
  }

  async remoteServersOnly(): Promise<boolean> {
    const settings = await this.selectionRead("settings.getWebServerSettings");
    if (!isRecord(settings) || typeof settings.remoteServersOnly !== "boolean")
      throw new DeployPrerequisiteError(
        "Cannot determine remoteServersOnly from settings.getWebServerSettings. Check the key's settings read permission and Dokploy version.",
      );
    return settings.remoteServersOnly;
  }

  async deploymentServer(serverId: string) {
    const server = await this.selectionRead("server.one", { serverId });
    if (!isRecord(server)) return null;
    return {
      id: text(server.serverId),
      type: text(server.serverType),
      status: text(server.serverStatus),
      ipAddress: text(server.ipAddress),
    };
  }

  /** Settings and server responses can contain credentials. Never forward their bodies. */
  private async selectionRead(
    procedure: "settings.isCloud" | "settings.getWebServerSettings" | "server.one",
    query?: Record<string, string>,
  ): Promise<unknown> {
    try {
      return await this.get(procedure, query);
    } catch (error) {
      const status = error instanceof DokployApiError ? error.status : undefined;
      if (error instanceof DeployPrerequisiteError) throw error;
      if (status === 404 && procedure === "server.one")
        throw new DeployPrerequisiteError(
          "Dokploy server.one could not find the server (404). Check target.dokploy.serverId and its visibility to this API key.",
        );
      if (status === 401 || status === 403) {
        const permission =
          procedure === "server.one"
            ? "server read permission and access to target.dokploy.serverId"
            : "settings read permission";
        throw new DeployPrerequisiteError(
          `Dokploy denied ${procedure} (${status}). Check ${permission} for this API key.`,
        );
      }
      throw new DeployPrerequisiteError(
        `Could not verify Dokploy placement with ${procedure}. Check the API URL, version and read permissions.`,
      );
    }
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
    const body = await this.getOrNull("compose.one", { composeId: id });
    return body === null ? null : parseCompose(body);
  }

  async createCompose(
    input: {
      name: string;
      appName: string;
      environmentId: string;
      serverId?: string;
    },
    saveId?: (id: string) => void,
  ): Promise<DokployCompose> {
    const body = await this.post("compose.create", {
      ...input,
      composeType: "docker-compose",
      sourceType: "git",
    });
    return parseCompose(body, saveId);
  }

  async updateCompose(
    id: string,
    fields: {
      name: string;
      customGitUrl: string;
      customGitBranch: string;
      customGitSSHKeyId: string | null;
      composePath: string;
      autoDeploy?: boolean;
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

  /** `null` when Dokploy answers 404. */
  async findPostgres(id: string): Promise<DokployPostgres | null> {
    const body = await this.getOrNull("postgres.one", { postgresId: id });
    return body === null ? null : parsePostgres(body);
  }

  async createPostgres(
    input: {
      name: string;
      appName: string;
      environmentId: string;
      serverId?: string;
      databaseName: string;
      databaseUser: string;
      databasePassword: string;
      dockerImage: string;
    },
    saveId?: (id: string) => void,
  ): Promise<DokployPostgres> {
    return parsePostgres(await this.post("postgres.create", input), saveId, true);
  }

  /** Pulls the image and answers once the database runs. */
  async startPostgres(id: string): Promise<void> {
    await this.post("postgres.deploy", { postgresId: id });
  }

  async createBackup(input: {
    postgresId: string;
    destinationId: string;
    schedule: string;
    keepLatestCount: number;
    database: string;
    prefix: string;
  }): Promise<string> {
    const body = await this.post("backup.create", {
      ...input,
      databaseType: "postgres",
      backupType: "database",
      enabled: true,
    });
    const id = isRecord(body) ? text(body.backupId) : null;
    if (id === null || !isRecord(body)) {
      throw new DeployFailedError("Dokploy did not return a backup schedule id.");
    }
    verifyJob(body, { postgresId: input.postgresId, destinationId: input.destinationId });
    return id;
  }

  /** Dokploy wants every field, so the ones that do not change are sent back as they were read. */
  async updateBackup(backup: DokployBackup): Promise<void> {
    const { id, ...fields } = backup;
    await this.post("backup.update", {
      backupId: id,
      ...fields,
      databaseType: "postgres",
    });
  }

  async removeBackup(id: string): Promise<void> {
    await this.post("backup.remove", { backupId: id });
  }

  /** Newest first. */
  async listBackupRuns(backupId: string): Promise<DokployDeployment[]> {
    return parseDeployments(
      await this.get("deployment.allByType", { id: backupId, type: "backup" }),
    );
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
    return parseDeployments(await this.get("deployment.allByCompose", { composeId }));
  }

  async deploymentDiagnostic(
    deploymentId: string,
    startup = false,
    timeoutMs = 5000,
  ): Promise<Diagnostic | undefined> {
    try {
      // One bounded, optional read. Never retry diagnostics or recheck authentication.
      const procedure = "deployment.readLogs";
      const query = new URLSearchParams({ deploymentId, tail: "100" });
      const logs = await this.sendOnce(
        "GET",
        procedure,
        `${procedure}?${query}`,
        undefined,
        timeoutMs,
      );
      if (!logs) return undefined;
      if (startup) return startupDiagnostic(logs);
      return (
        diagnoseLogs(logs) ?? {
          stage: "deployment",
          evidence: "Dokploy reported a failed deployment.",
          logs: "inconclusive",
          nextStep: "Inspect the first failing step in the deployment logs.",
        }
      );
    } catch {
      return undefined;
    }
  }

  async listSchedules(composeId: string): Promise<DokploySchedule[]> {
    const body = await this.get("schedule.list", { id: composeId, scheduleType: "compose" });
    return jobList(body, "scheduleId", { composeId, scheduleType: "compose" }).map(
      ({ id, entry }) => {
        const name = text(entry.name);
        if (!name) throw new DeployFailedError("Dokploy returned an incomplete schedule list.");
        return {
          id,
          name,
          cronExpression: text(entry.cronExpression) ?? "",
          command: text(entry.command) ?? "",
          serviceName: text(entry.serviceName),
          shellType: text(entry.shellType) ?? "bash",
          timezone: text(entry.timezone),
          enabled: entry.enabled === true,
          runs: Array.isArray(entry.deployments) ? parseDeployments(entry.deployments) : [],
        };
      },
    );
  }

  async createSchedule(
    composeId: string,
    schedule: Omit<DokploySchedule, "id" | "enabled" | "runs">,
  ): Promise<string> {
    const body = await this.post("schedule.create", {
      ...schedule,
      scheduleType: "compose",
      composeId,
      enabled: true,
    });
    const id = isRecord(body) ? text(body.scheduleId) : null;
    if (id === null || !isRecord(body)) {
      throw new DeployFailedError("Dokploy did not return a schedule id.");
    }
    verifyJob(body, { composeId, scheduleType: "compose" });
    return id;
  }

  async updateSchedule(
    composeId: string,
    id: string,
    schedule: Omit<DokploySchedule, "id" | "runs">,
  ): Promise<void> {
    await this.post("schedule.update", {
      ...schedule,
      scheduleId: id,
      scheduleType: "compose",
      composeId,
    });
  }

  async deleteSchedule(id: string): Promise<void> {
    await this.post("schedule.delete", { scheduleId: id });
  }

  private async getOrNull(procedure: string, query: Record<string, string>): Promise<unknown> {
    try {
      return await this.get(procedure, query);
    } catch (error) {
      if (error instanceof DokployApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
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
    logTimeout = 5000,
  ): Promise<unknown> {
    let response: Response;
    let answer: string;
    try {
      response = await this.fetchImpl(`${this.apiRoot}/${path}`, {
        method,
        ...(procedure === "deployment.readLogs"
          ? { signal: AbortSignal.timeout(logTimeout), redirect: "error" as const }
          : {}),
        headers: {
          Accept: "application/json",
          "x-api-key": this.apiKey,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      answer = await response.text();
    } catch (error) {
      throw new TransientApiError(
        `Could not reach the Dokploy API at ${new URL(this.apiRoot).origin}: ${networkReason(error)}`,
      );
    }
    if (response.status < 200 || response.status >= 300) {
      // Some Dokploy versions also return a bare 401 for a permission or placement
      // failure. Check authentication with a read only. Never replay a create.
      if (
        response.status === 401 &&
        procedure !== "deployment.readLogs" &&
        procedure !== "settings.isCloud" &&
        procedure !== "project.all"
      ) {
        await this.get("project.all");
      }
      throw this.apiError(response.status, procedure, answer, body);
    }
    if (answer.trim() === "") {
      return null;
    }
    // The classifier accepts both plain log text and JSON-encoded lines.
    if (procedure === "deployment.readLogs") return answer;
    try {
      return JSON.parse(answer) as unknown;
    } catch {
      throw new DeployFailedError(
        `Dokploy ${procedure} did not answer JSON. Check that the URL is a Dokploy instance.`,
      );
    }
  }

  private apiError(
    status: number,
    procedure: string,
    answer: string,
    request?: Record<string, unknown>,
  ): Error {
    if (status === 429)
      return new DeployPrerequisiteError(
        `Dokploy rate limited ${procedure} (429). Wait before retrying.`,
      );
    if (status === 401 || status === 403) {
      if (status === 401 && (procedure === "settings.isCloud" || procedure === "project.all"))
        return new DeployPrerequisiteError(
          `Dokploy refused DOKPLOY_API_KEY on ${procedure}. Check DOKPLOY_URL and the key for this instance.`,
        );
      if (procedure === "compose.create" || procedure === "postgres.create")
        return new DeployPrerequisiteError(
          `Dokploy denied ${procedure} (${status}). Check project create permission and target.dokploy.serverId if this instance only deploys to remote servers.`,
        );
      return new DokployApiError(
        status,
        `Dokploy denied ${procedure} (${status}). Check the API key's permissions for this operation.`,
      );
    }
    if (/^(backup|schedule)\./.test(procedure) && [404, 405, 501].includes(status))
      return new DokployApiError(
        status,
        `Dokploy cannot perform ${procedure} (${status}). Check resource access and whether this Dokploy version supports the operation before retrying.`,
      );
    const { message, fields } = parseError(answer);
    const invalid = fields.filter((name) => request && Object.hasOwn(request, name));
    const detail =
      procedure === "backup.create" && message && /destination not found/i.test(message)
        ? " Destination not found."
        : "";
    const hint =
      failureHint(answer) ||
      "Check the operation in Dokploy and inspect the deployment logs if it started.";
    const full = `Dokploy API ${status} on ${procedure}${invalid.length ? ` (${invalid.join(", ")})` : ""}.${detail} ${hint}`;
    return status >= 500 ? new TransientApiError(full) : new DokployApiError(status, full);
  }
}

/** A backup or cron run in the words `status` already uses for Coolify's. */
export function runStatus(status: string): string {
  return RUN_STATUSES[status] ?? status;
}

const RUN_STATUSES: Readonly<Record<string, string>> = { done: "success", error: "failed" };

/** A network error or a 5xx: retried on reads, then rethrown as `DeployFailedError`. */
class TransientApiError extends Error {}

function placement(body: Record<string, unknown>) {
  return {
    environmentId: dokployIdSchema.safeParse(body.environmentId).data ?? null,
    serverId: body.serverId === null ? null : dokployIdSchema.safeParse(body.serverId).data,
  };
}

/** A create may return an ID but omit other required fields. Keep the ID for a safe retry. */
function resourceId(body: unknown, key: "composeId" | "postgresId", saveId?: (id: string) => void) {
  const id = isRecord(body) ? dokployIdSchema.safeParse(body[key]).data : undefined;
  if (id) saveId?.(id);
  return id ?? null;
}

function parseCompose(body: unknown, saveId?: (id: string) => void): DokployCompose {
  const id = resourceId(body, "composeId", saveId);
  const appName = isRecord(body) ? text(body.appName) : null;
  if (!isRecord(body) || id === null || appName === null) {
    throw new DeployFailedError("Dokploy returned no Compose application.");
  }
  return {
    id,
    appName,
    env: typeof body.env === "string" ? body.env : "",
    createEnvFile: body.createEnvFile !== false,
    ...placement(body),
  };
}

/** Resource-scoped responses can omit the parent, but must never contradict it.
 * A repeated ID is unsafe: duplicate cleanup would remove the retained job. */
function verifyJob(entry: Record<string, unknown>, expected: Record<string, string>) {
  for (const [field, value] of Object.entries(expected)) {
    if (field in entry && entry[field] !== value)
      throw new DeployFailedError(
        `Dokploy returned a job with a conflicting ${field}. Check the selected resource before retrying.`,
      );
  }
}

function jobList(body: unknown, key: "scheduleId" | "backupId", expected: Record<string, string>) {
  const seen = new Set<string>();
  const invalid = new DeployFailedError(
    `Dokploy returned an incomplete or ambiguous job list (${key}). Check permissions and the selected resource.`,
  );
  if (!Array.isArray(body)) throw invalid;
  return body.map((entry: unknown) => {
    if (!isRecord(entry)) throw invalid;
    const id = text(entry[key]);
    if (!id || seen.has(id)) throw invalid;
    seen.add(id);
    verifyJob(entry, expected);
    return { id, entry };
  });
}

function parsePostgres(
  body: unknown,
  saveId?: (id: string) => void,
  created = false,
): DokployPostgres {
  const id = resourceId(body, "postgresId", saveId);
  const appName = isRecord(body) ? text(body.appName) : null;
  const password = isRecord(body) ? text(body.databasePassword) : null;
  if (!isRecord(body) || id === null || appName === null || password === null) {
    throw new DeployFailedError("Dokploy returned no Postgres database, or not its password.");
  }
  return {
    id,
    name: text(body.name) ?? id,
    appName,
    password,
    major: imageMajor(body.dockerImage),
    status: text(body.applicationStatus),
    externalPort: typeof body.externalPort === "number" ? body.externalPort : null,
    ...placement(body),
    // A new database is returned without this list.
    backups:
      body.backups === undefined
        ? created
          ? []
          : null
        : jobList(body.backups, "backupId", { postgresId: id }).map(({ id: backupId, entry }) => {
            const destinationId = text(entry.destinationId);
            const schedule = text(entry.schedule);
            const database = text(entry.database);
            if (
              !destinationId ||
              typeof entry.enabled !== "boolean" ||
              !schedule ||
              typeof entry.prefix !== "string" ||
              !database
            )
              throw new DeployFailedError(
                "Dokploy returned an incomplete backup list. Check backup read permissions and the schedule in Dokploy before retrying.",
              );
            return {
              id: backupId,
              destinationId,
              schedule,
              enabled: entry.enabled,
              keepLatestCount:
                typeof entry.keepLatestCount === "number" ? entry.keepLatestCount : null,
              database,
              prefix: entry.prefix,
              serviceName: text(entry.serviceName),
              metadata: entry.metadata ?? null,
            };
          }),
  };
}

function parseDeployments(body: unknown): DokployDeployment[] {
  return records(body, "deployment list").flatMap((entry) => {
    const id = text(entry.deploymentId);
    const status = text(entry.status);
    return id === null || status === null
      ? []
      : [{ id, status, title: text(entry.title) ?? "", createdAt: text(entry.createdAt) }];
  });
}

/** Field names only: a validation error could otherwise repeat a value that was sent. */
function parseError(answer: string): {
  message: string | null;
  fields: string[];
} {
  let body: unknown;
  try {
    body = JSON.parse(answer);
  } catch {
    return { message: null, fields: [] };
  }
  if (!isRecord(body)) {
    return { message: null, fields: [] };
  }
  const zodError = isRecord(body.data) ? body.data.zodError : undefined;
  const fieldErrors = isRecord(zodError) ? zodError.fieldErrors : undefined;
  return {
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
