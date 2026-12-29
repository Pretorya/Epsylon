import { imageMajor } from "../../manifest/postgres.js";
import { DeployFailedError, DeployPrerequisiteError } from "../errors.js";
import { diagnoseLogs, failureHint, networkReason, startupDiagnostic } from "../failures.js";
import { directUrlFallbacks } from "../inputs.js";
import { coolifyApiRoot } from "./inputs.js";

export interface CoolifyResource {
  uuid: string;
  name: string;
}

export interface CoolifyComposeDomain {
  name: string;
  domain: string;
}

export interface CoolifyEnvBinding {
  key: string;
  value: string;
  is_shown_once: boolean;
  is_buildtime?: boolean;
}

/**
 * Body for `POST /api/v1/applications/public` and `PATCH /api/v1/applications/{uuid}`.
 * Coolify reads the compose file from the git clone. Do not send `docker_compose_raw`.
 * No `instant_deploy`: Coolify would queue a build before the environment variables
 * are sent. {@link CoolifyClient.startDeployment} runs after them instead.
 */
export interface CoolifyApplicationBody {
  name: string;
  project_uuid?: string;
  server_uuid?: string;
  environment_name?: string;
  environment_uuid?: string;
  git_repository: string;
  git_branch: string;
  build_pack: "dockercompose";
  use_build_secrets?: boolean;
  is_auto_deploy_enabled?: boolean;
  base_directory: "/";
  docker_compose_location: string;
  /** Deploy-key route only, on create (ADR-0007). `PATCH` does not accept it. */
  private_key_uuid?: string;
  autogenerate_domain?: false;
  docker_compose_domains?: readonly CoolifyComposeDomain[];
  force_domain_override?: boolean;
  /** Joins the destination network, where the standalone database answers on its uuid (ADR-0011). */
  connect_to_docker_network?: boolean;
}

/**
 * Body for `POST /api/v1/databases/postgresql` (ADR-0011). It carries the generated password:
 * never log it, and never put it in an error message.
 */
export interface CoolifyPostgresBody {
  name: string;
  project_uuid: string;
  server_uuid: string;
  environment_name?: string;
  environment_uuid?: string;
  image: string;
  postgres_user: string;
  postgres_password: string;
  postgres_db: string;
  is_public: false;
  instant_deploy: true;
}

/** A team storage from `GET /s3-storages`. Coolify never returns the secret. */
export interface CoolifyS3Storage {
  uuid: string;
  name: string;
  /** Free text set by whoever created the storage. */
  region: string | null;
  isUsable: boolean;
}

/** Fields Epsylon sends for a database backup schedule (ADR-0011). */
export interface CoolifyBackupBody {
  frequency: string;
  save_s3: true;
  s3_storage_uuid: string;
  disable_local_backup: true;
  dump_all: false;
  database_backup_retention_days_s3: number;
  enabled?: true;
}

export interface CoolifyBackupSchedule {
  uuid: string;
  frequency: string;
  enabled: boolean;
  saveS3: boolean;
  /** Every S3 destination of the schedule. */
  storageUuids: readonly string[];
  retentionDaysS3: number | null;
}

export interface CoolifyBackupExecution {
  status: string;
  size: number | null;
  createdAt: string | null;
  /** Path of the dump on the server; the S3 key is the same without its leading `/`. */
  filename: string | null;
}

export interface CoolifyDatabase {
  major: number | null;
  uuid: string;
  name: string;
  /** Coolify's `status`, such as `running:healthy`, or `null` when absent. */
  status: string | null;
  isPublic: boolean;
}

export interface CoolifyDeployment {
  deploymentUuid: string;
  message: string;
}

export interface CoolifyApplication {
  uuid: string;
  /** Only when the API exposes the loaded Compose file. Never retain the raw YAML. */
  databaseAliases?: string[];
  domains: readonly string[];
  /**
   * The application clones through a deploy key. `GET /applications/{uuid}` hides
   * `private_key_id`, so this reads `git_repository`: the deploy key route stores the SSH URL,
   * the public route stores `owner/repo` or an HTTPS URL.
   */
  clonesWithDeployKey: boolean;
  /** `destination.server.ip`: an IP, a hostname, or `host.docker.internal` for Coolify's own host. */
  serverIp: string | null;
}

/** Fields Epsylon sends for a scheduled task (ADR-0009). */
export interface CoolifyScheduledTaskBody {
  name: string;
  command: string;
  frequency: string;
  container: string;
  timeout: number;
}

export interface CoolifyScheduledTask extends Omit<CoolifyScheduledTaskBody, "command"> {
  /**
   * `null` when Coolify leaves it out: the task list of Coolify 4.7 does not return `command`
   * (checked live in the 0.3 dogfood, #119).
   */
  command: string | null;
  uuid: string;
  enabled: boolean;
  consecutiveFailures: number;
  disabledReason: string | null;
}

export interface CoolifyClientOptions {
  apiUrl: string;
  token: string;
  fetch?: typeof fetch;
  /**
   * How `GET` requests retry a network error or a 5xx. Writes (`POST`, `PATCH`, `DELETE`) are
   * never retried: Coolify may have applied one whose answer was lost.
   */
  readRetry?: { attempts: number; delayMs: number };
}

/** Three tries, 1 s then 2 s apart: the API drops connections under build load (issue #118). */
const DEFAULT_READ_RETRY = { attempts: 3, delayMs: 1000 };

/**
 * Coolify v4 HTTP API. The product is v4; the path on that generation is `/api/v1`.
 * The source path is a Docker Compose application from git. See
 * `docs/spikes/coolify-build-context.md`.
 */
export class CoolifyClient {
  readonly apiRoot: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly readRetry: { attempts: number; delayMs: number };

  constructor(options: CoolifyClientOptions) {
    this.apiRoot = coolifyApiRoot(options.apiUrl);
    if (options.token.trim() === "") {
      throw new DeployPrerequisiteError("COOLIFY_TOKEN is not set.");
    }
    this.token = options.token.trim();
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    const retry = options.readRetry ?? DEFAULT_READ_RETRY;
    this.readRetry = { attempts: Math.max(1, Math.floor(retry.attempts)), delayMs: retry.delayMs };
  }

  listProjects(): Promise<CoolifyResource[]> {
    return this.list("/projects", "project");
  }

  listServers(): Promise<CoolifyResource[]> {
    return this.list("/servers", "server");
  }

  /** `POST /applications/private-deploy-key` when the body has a key, `/applications/public` otherwise. */
  createApplication(body: CoolifyApplicationBody): Promise<{ uuid: string }> {
    const route =
      body.private_key_uuid === undefined
        ? "/applications/public"
        : "/applications/private-deploy-key";
    return this.sendApplication("POST", route, body);
  }

  updateApplication(uuid: string, body: CoolifyApplicationBody): Promise<{ uuid: string }> {
    return this.sendApplication("PATCH", applicationPath(uuid), body);
  }

  upsertEnvs(uuid: string, data: readonly CoolifyEnvBinding[]): Promise<void> {
    return this.send("PATCH", `${applicationPath(uuid)}/envs/bulk`, { data }).then(() => undefined);
  }

  /**
   * `POST /api/v1/deploy?uuid=…`. Coolify returns the queued deployment, or the one
   * already waiting for this application.
   */
  async startDeployment(uuid: string): Promise<CoolifyDeployment> {
    const body = await this.send("POST", `/deploy?uuid=${encodeURIComponent(uuid)}`);
    const entries = isRecord(body) && Array.isArray(body.deployments) ? body.deployments : [];
    const entry = entries.find(
      (item): item is Record<string, unknown> => isRecord(item) && item.resource_uuid === uuid,
    );
    const message =
      entry !== undefined && typeof entry.message === "string" ? entry.message : "no message";
    if (
      entry === undefined ||
      typeof entry.deployment_uuid !== "string" ||
      entry.deployment_uuid === ""
    ) {
      const detail =
        message === "Unauthorized to deploy this application."
          ? message
          : failureHint(entry ?? body) || "no message";
      throw new DeployFailedError(
        `Coolify did not start a deployment for ${uuid}: ${detail} Check the application permissions and deployment logs in Coolify.`,
      );
    }
    return { deploymentUuid: entry.deployment_uuid, message };
  }

  /**
   * `GET /api/v1/deployments/applications/{uuid}?take=…`, newest first. Coolify answers
   * `{ count, deployments }`; a bare array is accepted too.
   */
  async listDeployments(
    applicationUuid: string,
    take = 1,
  ): Promise<{ deploymentUuid: string; status: string; createdAt: string | null }[]> {
    const body = await this.send(
      "GET",
      `/deployments/applications/${encodeURIComponent(applicationUuid)}?take=${take}`,
    );
    const list = Array.isArray(body) ? body : isRecord(body) ? body.deployments : undefined;
    if (!Array.isArray(list)) {
      throw new DeployFailedError(`Coolify returned no deployment list for ${applicationUuid}.`);
    }
    return list.flatMap((entry) => {
      if (
        !isRecord(entry) ||
        typeof entry.deployment_uuid !== "string" ||
        typeof entry.status !== "string"
      ) {
        return [];
      }
      const createdAt = typeof entry.created_at === "string" ? entry.created_at : null;
      return [{ deploymentUuid: entry.deployment_uuid, status: entry.status, createdAt }];
    });
  }

  /** `POST /api/v1/databases/postgresql`. The response holds the uuid only. */
  async createPostgresDatabase(body: CoolifyPostgresBody): Promise<{ uuid: string }> {
    const response = await this.send("POST", "/databases/postgresql", body);
    if (!isRecord(response) || typeof response.uuid !== "string" || response.uuid === "") {
      throw new DeployFailedError("Coolify did not return a database uuid.");
    }
    return { uuid: response.uuid };
  }

  /** `GET /api/v1/databases/{uuid}`, or `null` when Coolify answers 404. */
  async findDatabase(uuid: string): Promise<CoolifyDatabase | null> {
    let body: unknown;
    try {
      body = await this.send("GET", databasePath(uuid));
    } catch (error) {
      if (error instanceof DeployFailedError && error.message.startsWith("Coolify API 404")) {
        return null;
      }
      throw error;
    }
    if (!isRecord(body) || typeof body.uuid !== "string" || body.uuid === "") {
      throw new DeployFailedError(`Coolify returned no database for ${uuid}.`);
    }
    return {
      uuid: body.uuid,
      name: typeof body.name === "string" ? body.name : body.uuid,
      status: typeof body.status === "string" && body.status !== "" ? body.status : null,
      major: imageMajor(body.image),
      isPublic: body.is_public === true,
    };
  }

  /** Only needed to connect a new migration application to an existing database. */
  async internalDatabaseUrl(uuid: string): Promise<string | null> {
    const body = await this.send("GET", databasePath(uuid));
    return isRecord(body) && body.uuid === uuid && typeof body.internal_db_url === "string"
      ? body.internal_db_url
      : null;
  }

  /** `GET /api/v1/s3-storages`: the team's backup storages. */
  async listS3Storages(): Promise<CoolifyS3Storage[]> {
    const body = await this.send("GET", "/s3-storages");
    if (!Array.isArray(body)) {
      throw new DeployFailedError("Coolify returned no S3 storage list.");
    }
    return body.flatMap((entry) =>
      isRecord(entry) && typeof entry.uuid === "string" && entry.uuid !== ""
        ? [
            {
              uuid: entry.uuid,
              name: typeof entry.name === "string" ? entry.name : entry.uuid,
              region: typeof entry.region === "string" && entry.region !== "" ? entry.region : null,
              isUsable: entry.is_usable === true,
            },
          ]
        : [],
    );
  }

  /** `GET /api/v1/databases/{uuid}/backups`. */
  async listDatabaseBackups(databaseUuid: string): Promise<CoolifyBackupSchedule[]> {
    const body = await this.send("GET", `${databasePath(databaseUuid)}/backups`);
    if (!Array.isArray(body)) {
      throw new DeployFailedError(`Coolify returned no backup list for database ${databaseUuid}.`);
    }
    return body.flatMap((entry) => {
      const schedule = parseBackupSchedule(entry);
      return schedule === null ? [] : [schedule];
    });
  }

  async createDatabaseBackup(
    databaseUuid: string,
    backup: CoolifyBackupBody,
  ): Promise<{ uuid: string }> {
    const body = await this.send("POST", `${databasePath(databaseUuid)}/backups`, backup);
    if (!isRecord(body) || typeof body.uuid !== "string" || body.uuid === "") {
      throw new DeployFailedError("Coolify did not return a backup schedule uuid.");
    }
    return { uuid: body.uuid };
  }

  async updateDatabaseBackup(
    databaseUuid: string,
    backupUuid: string,
    backup: Partial<CoolifyBackupBody>,
  ): Promise<void> {
    await this.send("PATCH", backupPath(databaseUuid, backupUuid), backup);
  }

  /** Deletes the schedule and its executions. Dumps already in S3 stay there. */
  async deleteDatabaseBackup(databaseUuid: string, backupUuid: string): Promise<void> {
    await this.send("DELETE", backupPath(databaseUuid, backupUuid));
  }

  /** Newest execution of a schedule, or `null` when it never ran. */
  async lastBackupExecution(
    databaseUuid: string,
    backupUuid: string,
  ): Promise<CoolifyBackupExecution | null> {
    const body = await this.send("GET", `${backupPath(databaseUuid, backupUuid)}/executions`);
    const list = Array.isArray(body) ? body : isRecord(body) ? body.executions : undefined;
    if (!Array.isArray(list)) {
      return null;
    }
    const newest = list
      .filter(isRecord)
      .sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")))[0];
    if (newest === undefined || typeof newest.status !== "string") {
      return null;
    }
    return {
      status: newest.status,
      size: typeof newest.size === "number" ? newest.size : null,
      createdAt: typeof newest.created_at === "string" ? newest.created_at : null,
      filename: typeof newest.filename === "string" ? newest.filename : null,
    };
  }

  /** `DELETE /api/v1/databases/{uuid}` with its volumes. Integration test cleanup only. */
  async deleteDatabase(uuid: string): Promise<void> {
    const query = [
      "delete_configurations=true",
      "delete_volumes=true",
      "delete_connected_networks=true",
      "docker_cleanup=true",
    ].join("&");
    await this.send("DELETE", `${databasePath(uuid)}?${query}`);
  }

  /**
   * `GET /api/v1/applications/{uuid}/envs`: names and, when Coolify returns them, values, of the
   * production variables. Coolify also lists a preview copy of each one (`is_preview`); deleting
   * the production variable leaves that copy, so it must not count (0.4 dogfood, #144).
   */
  async listEnvs(applicationUuid: string): Promise<{ key: string; value: string | null }[]> {
    const body = await this.send("GET", `${applicationPath(applicationUuid)}/envs`);
    if (!Array.isArray(body)) {
      throw new DeployFailedError(`Coolify returned no env list for ${applicationUuid}.`);
    }
    return body.flatMap((entry) =>
      isRecord(entry) && typeof entry.key === "string" && entry.is_preview !== true
        ? [{ key: entry.key, value: typeof entry.value === "string" ? entry.value : null }]
        : [],
    );
  }

  /**
   * `DELETE /api/v1/applications/{uuid}` with its volumes, configuration, and networks.
   * Used by the opt-in integration test to clean up; `deploy` never deletes.
   */
  async deleteApplication(applicationUuid: string): Promise<void> {
    const query = [
      "delete_configurations=true",
      "delete_volumes=true",
      "delete_connected_networks=true",
      "docker_cleanup=true",
    ].join("&");
    await this.send("DELETE", `${applicationPath(applicationUuid)}?${query}`);
  }

  async startupDiagnostic(applicationId: string, serviceName: string, timeoutMs: number) {
    const query = new URLSearchParams({ lines: "100", service_name: serviceName });
    const body = await this.sendOnce(
      "GET",
      `${applicationPath(applicationId)}/logs?${query}`,
      undefined,
      timeoutMs,
    );
    const logs = isRecord(body) ? body.logs : body;
    if (!logs) return undefined;
    return startupDiagnostic(logs);
  }

  /** `GET /api/v1/deployments/{uuid}`: the deployment's `status`. */
  async deploymentStatus(deploymentUuid: string) {
    const body = await this.send("GET", `/deployments/${encodeURIComponent(deploymentUuid)}`);
    if (!isRecord(body) || typeof body.status !== "string" || body.status === "") {
      throw new DeployFailedError(`Coolify returned no status for deployment ${deploymentUuid}.`);
    }
    return {
      status: body.status,
      ...(body.status === "failed"
        ? {
            diagnostic: diagnoseLogs([body.error, body.message, body.logs]) ?? {
              stage: "deployment" as const,
              evidence: "The host reported a failed deployment.",
              nextStep: "Inspect the failed deployment and the first failing build step.",
              logs: body.logs ? ("inconclusive" as const) : ("unavailable" as const),
            },
          }
        : {}),
    };
  }

  /**
   * `GET /applications/{uuid}/scheduled-tasks`. Each entry embeds the whole application, so only
   * the task fields are read; the body is never logged.
   */
  async listScheduledTasks(applicationUuid: string): Promise<CoolifyScheduledTask[]> {
    const body = await this.send("GET", `${applicationPath(applicationUuid)}/scheduled-tasks`);
    if (!Array.isArray(body)) {
      throw new DeployFailedError(
        `Coolify returned no scheduled task list for ${applicationUuid}.`,
      );
    }
    return body.flatMap((entry) => {
      const task = parseScheduledTask(entry);
      return task === null ? [] : [task];
    });
  }

  async createScheduledTask(
    applicationUuid: string,
    task: CoolifyScheduledTaskBody,
  ): Promise<{ uuid: string }> {
    const body = await this.send(
      "POST",
      `${applicationPath(applicationUuid)}/scheduled-tasks`,
      task,
    );
    if (!isRecord(body) || typeof body.uuid !== "string" || body.uuid === "") {
      throw new DeployFailedError("Coolify did not return a scheduled task uuid.");
    }
    return { uuid: body.uuid };
  }

  async updateScheduledTask(
    applicationUuid: string,
    taskUuid: string,
    task: Partial<CoolifyScheduledTaskBody>,
  ): Promise<void> {
    await this.send("PATCH", scheduledTaskPath(applicationUuid, taskUuid), task);
  }

  async deleteScheduledTask(applicationUuid: string, taskUuid: string): Promise<void> {
    await this.send("DELETE", scheduledTaskPath(applicationUuid, taskUuid));
  }

  /** Status of the newest run (`success`, `failed`, `running`, `skipped`), or `null` without runs. */
  async lastScheduledTaskRun(applicationUuid: string, taskUuid: string): Promise<string | null> {
    const body = await this.send(
      "GET",
      `${scheduledTaskPath(applicationUuid, taskUuid)}/executions`,
    );
    const list = Array.isArray(body) ? body : isRecord(body) ? body.executions : undefined;
    if (!Array.isArray(list)) {
      return null;
    }
    const newest = list
      .filter(isRecord)
      .sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")))[0];
    return typeof newest?.status === "string" ? newest.status : null;
  }

  /** `settings.server_timezone` of a server, or `null` when Coolify does not report one. */
  async serverTimezone(serverUuid: string): Promise<string | null> {
    const body = await this.send("GET", `/servers/${encodeURIComponent(serverUuid)}`);
    const settings = isRecord(body) ? body.settings : undefined;
    const timezone = isRecord(settings) ? settings.server_timezone : undefined;
    return typeof timezone === "string" && timezone !== "" ? timezone : null;
  }

  /** `null` when this uuid is not an application. A service uuid from an older deploy is that case. */
  async findApplication(uuid: string): Promise<CoolifyApplication | null> {
    try {
      return parseApplication(await this.send("GET", applicationPath(uuid)));
    } catch (error) {
      if (error instanceof DeployFailedError && error.message.startsWith("Coolify API 404")) {
        return null;
      }
      throw error;
    }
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

  /** A `409` domain conflict is a {@link CoolifyDomainConflictError}; the caller decides. */
  private async sendApplication(
    method: string,
    path: string,
    body: CoolifyApplicationBody,
  ): Promise<{ uuid: string }> {
    return await this.send(method, path, body).then(parseApplicationUuid);
  }

  private async send(method: string, path: string, body?: unknown): Promise<unknown> {
    const attempts = method === "GET" ? this.readRetry.attempts : 1;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.sendOnce(method, path, body);
      } catch (error) {
        if (!(error instanceof TransientApiError)) {
          throw error;
        }
        if (attempt >= attempts) {
          const suffix = attempts > 1 ? ` (after ${attempts} attempts)` : "";
          throw new DeployFailedError(`${error.message}${suffix}`);
        }
        await delay(this.readRetry.delayMs * attempt);
      }
    }
  }

  private async sendOnce(
    method: string,
    path: string,
    body?: unknown,
    logTimeout?: number,
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${this.token}`,
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(`${this.apiRoot}${path}`, {
        method,
        ...(logTimeout
          ? { signal: AbortSignal.timeout(logTimeout), redirect: "error" as const }
          : {}),
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      text = await response.text();
    } catch (error) {
      throw new TransientApiError(
        `Could not reach the Coolify API at ${new URL(this.apiRoot).origin}/api/v1: ${networkReason(error)}`,
      );
    }
    if (response.status < 200 || response.status >= 300) {
      const message = formatApiError(response.status, text, body);
      if (response.status === 409) {
        throw new CoolifyDomainConflictError(message, domainConflictMessages(text, this.token));
      }
      if (response.status >= 500) {
        throw new TransientApiError(message);
      }
      throw new DeployFailedError(message);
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

/** A network error or a 5xx: `send` retries it on reads, then rethrows it as `DeployFailedError`. */
class TransientApiError extends Error {}

function delay(ms: number): Promise<void> {
  return ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));
}

function scheduledTaskPath(applicationUuid: string, taskUuid: string): string {
  return `${applicationPath(applicationUuid)}/scheduled-tasks/${encodeURIComponent(taskUuid)}`;
}

function parseScheduledTask(entry: unknown): CoolifyScheduledTask | null {
  if (!isRecord(entry) || typeof entry.uuid !== "string" || typeof entry.name !== "string") {
    return null;
  }
  return {
    uuid: entry.uuid,
    name: entry.name,
    command: typeof entry.command === "string" ? entry.command : null,
    frequency: typeof entry.frequency === "string" ? entry.frequency : "",
    container: typeof entry.container === "string" ? entry.container : "",
    timeout: typeof entry.timeout === "number" ? entry.timeout : 0,
    enabled: entry.enabled !== false,
    consecutiveFailures:
      typeof entry.consecutive_failures === "number" ? entry.consecutive_failures : 0,
    disabledReason: typeof entry.disabled_reason === "string" ? entry.disabled_reason : null,
  };
}

function databasePath(uuid: string): string {
  return `/databases/${encodeURIComponent(uuid)}`;
}

function backupPath(databaseUuid: string, backupUuid: string): string {
  return `${databasePath(databaseUuid)}/backups/${encodeURIComponent(backupUuid)}`;
}

function parseBackupSchedule(entry: unknown): CoolifyBackupSchedule | null {
  if (!isRecord(entry) || typeof entry.uuid !== "string" || entry.uuid === "") {
    return null;
  }
  const storages = new Set<string>();
  if (Array.isArray(entry.s3_storage_uuids)) {
    for (const uuid of entry.s3_storage_uuids) {
      if (typeof uuid === "string" && uuid !== "") {
        storages.add(uuid);
      }
    }
  }
  if (typeof entry.s3_storage_uuid === "string" && entry.s3_storage_uuid !== "") {
    storages.add(entry.s3_storage_uuid);
  }
  return {
    uuid: entry.uuid,
    frequency: typeof entry.frequency === "string" ? entry.frequency : "",
    enabled: entry.enabled !== false,
    saveS3: entry.save_s3 === true,
    storageUuids: [...storages],
    retentionDaysS3:
      typeof entry.database_backup_retention_days_s3 === "number"
        ? entry.database_backup_retention_days_s3
        : null,
  };
}

function applicationPath(uuid: string): string {
  return `/applications/${encodeURIComponent(uuid)}`;
}

function parseApplicationUuid(body: unknown): { uuid: string } {
  if (!isRecord(body) || typeof body.uuid !== "string" || body.uuid === "") {
    throw new DeployFailedError("Coolify did not return an application uuid.");
  }
  return { uuid: body.uuid };
}

function parseApplication(body: unknown): CoolifyApplication {
  const { uuid } = parseApplicationUuid(body);
  if (!isRecord(body)) {
    throw new DeployFailedError("Coolify did not return an application uuid.");
  }
  let aliases: string[] = [];
  if (typeof body.docker_compose_raw === "string" && body.docker_compose_raw) {
    try {
      aliases = directUrlFallbacks(body.docker_compose_raw, "app");
    } catch {
      // The response may lack a readable Compose document. Check explicit host keys only.
    }
  }
  return {
    uuid,
    ...(aliases.length ? { databaseAliases: aliases } : {}),
    domains: applicationDomains(body),
    clonesWithDeployKey: clonesWithDeployKey(body),
    serverIp: serverIp(body),
  };
}

function serverIp(body: Record<string, unknown>): string | null {
  const destination = body.destination;
  const server = isRecord(destination) ? destination.server : undefined;
  const ip = isRecord(server) ? server.ip : undefined;
  return typeof ip === "string" && ip.trim() !== "" ? ip.trim() : null;
}

function clonesWithDeployKey(body: Record<string, unknown>): boolean {
  if (typeof body.private_key_id === "number") {
    return true;
  }
  const repository = body.git_repository;
  return typeof repository === "string" && /^(?:ssh:\/\/|[\w.-]+@)/.test(repository.trim());
}

/** `fqdn` and `docker_compose_domains` are the domain fields on an application. There is no `domains` array. */
function applicationDomains(body: Record<string, unknown>): string[] {
  const domains: string[] = [];
  pushDomainText(domains, body.fqdn);
  const composeDomains = body.docker_compose_domains;
  if (typeof composeDomains === "string") {
    const parsed = parseJson(composeDomains);
    if (parsed === undefined) {
      pushDomainText(domains, composeDomains);
    } else {
      pushDomainValue(domains, parsed);
    }
  } else {
    pushDomainValue(domains, composeDomains);
  }
  return domains;
}

function pushDomainValue(domains: string[], value: unknown): void {
  if (typeof value === "string") {
    pushDomainText(domains, value);
    return;
  }
  // A list (`[{ name, domain }]`) or, as Coolify stores it once the compose is loaded,
  // a map from service name to its domain (`{ "app": { "domain": "https://…" } }`).
  const entries = Array.isArray(value) ? value : isRecord(value) ? Object.values(value) : [];
  for (const entry of entries) {
    if (typeof entry === "string") {
      pushDomainText(domains, entry);
    } else if (isRecord(entry)) {
      pushDomainText(domains, entry.domain ?? entry.url ?? entry.fqdn);
    }
  }
}

function pushDomainText(domains: string[], value: unknown): void {
  if (typeof value !== "string") {
    return;
  }
  for (const part of value.split(",")) {
    const domain = part.trim();
    if (domain !== "") {
      domains.push(domain);
    }
  }
}

function parseJson(value: string): unknown | undefined {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function formatApiError(status: number, text: string, request: unknown): string {
  const prefix = `Coolify API ${status}: `;
  if (status === 401 || status === 403)
    return `${prefix}Check COOLIFY_TOKEN and its permissions. Provider details [redacted].`;
  // Preserve the specific retry signal for a Compose file Coolify has not loaded.
  if (status === 422 && text.includes("without docker_compose_raw"))
    return `${prefix}Cannot set docker_compose_domains without docker_compose_raw.`;
  const hint = failureHint(text);
  if (hint) return `${prefix}${hint}`;
  const parsed = parseJson(text);
  if (status === 422 && isRecord(parsed)) {
    const errors = parsed.errors;
    const fields =
      isRecord(errors) && isRecord(request)
        ? Object.keys(request).filter((key) => Object.hasOwn(errors, key))
        : [];
    return `${prefix}Validation failed.${fields.length ? ` Check ${fields.join(", ")}.` : ""}`;
  }
  return `${prefix}Request failed. Check the Coolify API logs and the application's deployment logs if it started.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Coolify's `409`: the hostname is already attached to another resource. Coolify only proceeds
 * with `force_domain_override`, and then routes the hostname to both resources.
 */
export class CoolifyDomainConflictError extends DeployFailedError {
  /** One line per conflicting resource, reconstructed from domain and resource names. */
  readonly conflicts: readonly string[];

  constructor(message: string, conflicts: readonly string[]) {
    super(message);
    this.name = "CoolifyDomainConflictError";
    this.conflicts = conflicts;
  }
}

function domainConflictMessages(text: string, token: string): string[] {
  const parsed = parseJson(text);
  if (!isRecord(parsed) || !Array.isArray(parsed.conflicts)) {
    return [];
  }
  return parsed.conflicts.flatMap((conflict) => {
    if (!isRecord(conflict)) {
      return [];
    }
    const { domain, resource_name: name, resource_type: type } = conflict;
    if (
      typeof name !== "string" ||
      typeof domain !== "string" ||
      !/^[\w.-]+$/.test(domain) ||
      !/^[\w .-]+$/.test(name) ||
      name.includes(token) ||
      domain.includes(token)
    )
      return [];
    const kind = type === "application" || type === "service" ? type : "resource";
    return [`Domain ${domain} is already in use by ${kind} '${name}'`];
  });
}
