import { randomUUID } from "node:crypto";
import {
  buildSecretNames,
  buildTimeVariables,
  COMPOSE_RELATIVE_PATH,
  KV_PASSWORD,
  MIGRATION_COMPOSE_PATH,
  repositoryPath,
  usesKv,
} from "../../generators/docker.js";
import { DIRECT_URL_NAMES } from "../../manifest/environment.js";
import { coolifyBlock } from "../../manifest/host.js";
import type { ManifestV1 } from "../../manifest/schema.js";
import { DeployFailedError, DeployPrerequisiteError } from "../errors.js";
import {
  blankToUndefined,
  directUrlFallbacks,
  domainAlreadyAttached,
  plainHttpWarning,
  readDeployFiles,
  requirePublicUrl,
  resolveApiUrl,
} from "../inputs.js";
import { MigrationSetupError, runMigrations } from "../migrations.js";
import {
  connectionVariableNames,
  generateDatabasePassword,
  requirePostgresVersion,
  withSecretHidden,
} from "../postgres.js";
import { applicationChanges, backupChanges, cronChanges, type DeployPreview } from "../preview.js";
import type {
  BackupChange,
  BackupStatus,
  CronSyncResult,
  CronTaskStatus,
  DatabaseChange,
  DatabaseStatus,
  DeploymentState,
  DeploymentStatus,
  DeploymentSummary,
  DriftReport,
  ServerHost,
  Target,
  TargetDeployInput,
  TargetDeployResult,
} from "../target.js";
import {
  type BackupSpec,
  backupPlan,
  backupSpec,
  backupStatus,
  resolveStorage,
  syncBackup,
} from "./backups.js";
import {
  type CoolifyApplication,
  type CoolifyApplicationBody,
  CoolifyClient,
  type CoolifyDeployment,
  CoolifyDomainConflictError,
  type CoolifyS3Storage,
} from "./client.js";
import {
  type CronTaskSpec,
  cronPlan,
  cronTaskSpecs,
  cronTaskStatuses,
  emptyCronSync,
  syncCronTasks,
  timezoneWarnings,
} from "./crons.js";
import { connectionEnv, postgresBody } from "./database.js";
import { computeDrift } from "./drift.js";
import {
  COOLIFY_NAMES,
  collectServiceEnv,
  PRIVATE_KEY_ENV,
  requireGitSource,
  requireToken,
  type ServiceEnv,
  selectUuid,
} from "./inputs.js";

const DEPLOYMENT_STATUSES: readonly DeploymentStatus[] = [
  "queued",
  "in_progress",
  "finished",
  "failed",
  "cancelled-by-user",
  "skipped",
];

function knownStatus(deploymentUuid: string, status: string): DeploymentStatus {
  if (!DEPLOYMENT_STATUSES.includes(status as DeploymentStatus)) {
    throw new DeployFailedError(
      `Coolify deployment ${deploymentUuid} has an unknown status. Check its logs in Coolify.`,
    );
  }
  return status as DeploymentStatus;
}

/** Coolify names its own machine this way; its public address is the Coolify URL's host. */
const LOCAL_SERVER = /^(host\.docker\.internal|localhost|127\.\d+\.\d+\.\d+|::1)$/i;

export interface CoolifyTargetOptions {
  fetch?: typeof fetch;
}

interface DeployPlan {
  client: CoolifyClient;
  serviceName: string;
  composeYaml: string;
  publicUrl: string;
  projectUuid: string;
  serverUuid: string;
  environmentName: string;
  environmentUuid: string | undefined;
  applicationUuid: string | null;
  /** `owner/repo` for github.com, for `PATCH`. */
  repository: string;
  /** Full clone URL, for create. */
  createRepository: string;
  branch: string;
  /** Set when the deploy-key route is used (ADR-0007). */
  privateKeyUuid: string | undefined;
  envs: readonly ServiceEnv[];
  /** Scheduled tasks for `vercel.crons`, checked before any call (ADR-0009). */
  cronSpecs: readonly CronTaskSpec[];
  /** Postgres was detected: `deploy` keeps a standalone Coolify database (ADR-0011). */
  postgres: boolean;
  databaseUuid: string | null;
  createDatabase: boolean;
  /** `target.coolify.backup`, checked before any call (ADR-0011). */
  backup: BackupSpec | null;
  /** `@vercel/kv` was detected: the Compose file has a Valkey service (#141). */
  kv: boolean;
  /** `KV_PASSWORD` from the environment, to send as given. */
  kvPassword: string | undefined;
}

/** The database step's outcome: what to report and the variables to send with the others. */
interface DatabaseStep {
  primary?: string | null;
  change: DatabaseChange | null;
  /** Initial connection variables or missing direct URL aliases on an existing application. */
  envs: readonly ServiceEnv[];
  /** The generated password, to keep out of error messages. */
  secret: string | null;
}

/**
 * Creates or updates a Coolify Docker Compose application from a public git repository.
 * Coolify clones that repository and builds `.epsylon/docker-compose.yml` inside the clone.
 * `target.coolify.applicationUuid` stores the application uuid. This class does not write the manifest.
 */
export class CoolifyTarget implements Target {
  readonly sharedDomainNote = "Coolify routes the hostname to both until you remove it there.";
  private readonly fetchImpl: typeof fetch | undefined;

  constructor(options: CoolifyTargetOptions = {}) {
    this.fetchImpl = options.fetch;
  }

  warnings(input: TargetDeployInput): string[] {
    const warning = plainHttpWarning(
      resolveApiUrl(coolifyBlock(input.manifest).apiUrl, input.env.COOLIFY_URL, COOLIFY_NAMES),
      COOLIFY_NAMES,
    );
    return warning === null ? [] : [warning];
  }

  async validate(input: TargetDeployInput): Promise<void> {
    await this.prepare(input);
  }

  private async inspect(input: TargetDeployInput) {
    const plan = await this.prepare(input);
    const existing =
      plan.applicationUuid === null
        ? null
        : await plan.client.findApplication(plan.applicationUuid);
    // Read-only: an unknown or unusable storage stops the run before anything is created.
    const storage =
      plan.backup === null ? null : await resolveStorage(plan.client, plan.backup.storage);
    const database = await readDatabase(input.manifest, plan, existing?.uuid ?? null);
    return { plan, existing, storage, database };
  }

  async preview(input: TargetDeployInput): Promise<DeployPreview> {
    const { manifest } = input;
    const { plan, existing, storage, database } = await this.inspect(input);
    const { client, backup, publicUrl } = plan;
    const warnings: string[] = [];
    if (existing) {
      checkCloneCredentials(existing.uuid, existing.clonesWithDeployKey, plan.privateKeyUuid);
      warnings.push(
        "The selected server and environment apply to creates. Existing resources stay in place.",
      );
    }
    const workerId = coolifyBlock(manifest).migrationUuid ?? null;
    if (manifest.database.migrations) {
      if (workerId) await checkWorker(plan, workerId);
      if (database) await migrationConnection(client, workerId, database);
    }
    const kv = await kvPasswordStep(plan, existing?.uuid ?? null);
    const variables = [...plan.envs, ...kv.envs].map((env) => env.key);
    variables.push(
      ...(database ? database.envs.map((env) => env.key) : connectionVariableNames(manifest)),
    );
    const attachDomain = !existing || !domainAlreadyAttached(existing.domains, publicUrl);
    if (attachDomain && existing?.domains.length)
      warnings.push(
        "Updating the Compose domain can replace existing hostnames. Check the current routing in Coolify.",
      );
    const changes = applicationChanges(manifest, {
      applicationId: existing?.uuid ?? null,
      workerId,
      domain: publicUrl,
      attachDomain,
      variables,
      writeEnvironment: variables.length > 0,
    });
    if (attachDomain)
      changes.push({
        resource: "domain",
        action: "unknown",
        detail: input.takeOverDomain
          ? "Coolify checks conflicts on write. Override requested, which can route to both resources."
          : "Coolify only checks ownership on write. A conflict would stop deployment.",
      });
    if (plan.postgres)
      changes.unshift({
        resource: "database",
        action: database ? "unchanged" : "create",
        detail: `Postgres ${plan.databaseUuid ?? "(new, empty)"}`,
      });
    const tasks = existing ? await client.listScheduledTasks(existing.uuid) : [];
    changes.push(...cronChanges(cronPlan(plan.cronSpecs, tasks)));
    if (backup && storage) {
      const diff = await backupPlan(client, plan.databaseUuid, backup, storage);
      changes.push(
        ...backupChanges(
          diff,
          `${storage.uuid} (${backup.schedule}, ${backup.retentionDays} days)`,
        ),
      );
    }
    return {
      serverId: plan.serverUuid,
      environment: plan.environmentUuid ?? plan.environmentName,
      changes,
      warnings,
    };
  }

  async deploy(input: TargetDeployInput): Promise<TargetDeployResult> {
    const { plan, existing, storage, database: prior } = await this.inspect(input);
    const database = prior ?? (await createDatabase(input.manifest, plan));
    try {
      const kv = await kvPasswordStep(plan, existing?.uuid ?? null);
      const withKv: DatabaseStep = { ...database, envs: [...database.envs, ...kv.envs] };
      return await hideSecret(database.secret, () =>
        hideSecret(kv.secret, () => this.deployApplication(input, plan, existing, withKv, storage)),
      );
    } catch (error) {
      throw rememberDatabase(error, database.change);
    }
  }

  private async deployApplication(
    input: TargetDeployInput,
    plan: DeployPlan,
    existing: CoolifyApplication | null,
    database: DatabaseStep,
    storage: CoolifyS3Storage | null,
  ): Promise<TargetDeployResult> {
    const envs = [...plan.envs, ...database.envs];
    const buildSecrets = buildSecretNames(input.manifest);
    if (buildSecrets.length || input.manifest.database.migrations) {
      const buildNames = new Set([...buildSecrets, ...buildTimeVariables(input.manifest)]);
      for (const binding of envs) binding.is_buildtime = buildNames.has(binding.key);
    }
    if (buildSecrets.length) {
      envs.push({
        key: "EPSYLON_BUILD_ID",
        value: randomUUID(),
        is_shown_once: false,
        is_buildtime: true,
      });
    }
    const migrate = async () => {
      if (input.manifest.database.migrations)
        await runMigrations(input, this, () => startMigrations(input, plan, database));
    };
    const conflicts: string[] = [];
    const takeOver = input.takeOverDomain === true;
    if (existing === null) {
      const created = await withDomainPolicy(plan, takeOver, conflicts, (force) =>
        createApplication(plan, applicationBody(input.manifest, plan, true, true, force)),
      );
      let deployment: CoolifyDeployment;
      let crons: CronSyncResult;
      let backup: BackupChange | null;
      try {
        await pushEnv(plan.client, created.uuid, envs);
        await migrate();
        deployment = await plan.client.startDeployment(created.uuid);
        crons = await syncCrons(plan, created.uuid, deployment.deploymentUuid);
        backup = await syncBackups(plan, database, storage, deployment.deploymentUuid);
      } catch (error) {
        throw rememberApplication(error, created.uuid);
      }
      return {
        serviceUuid: created.uuid,
        created: true,
        url: plan.publicUrl,
        domains: [plan.publicUrl],
        deploymentUuid: deployment.deploymentUuid,
        domainConflicts: conflicts,
        crons,
        database: database.change,
        backup,
      };
    }

    checkCloneCredentials(existing.uuid, existing.clonesWithDeployKey, plan.privateKeyUuid);
    await migrate();
    let attachDomain = !domainAlreadyAttached(existing.domains, plan.publicUrl);
    try {
      await withDomainPolicy(plan, takeOver, conflicts, (force) =>
        plan.client.updateApplication(
          existing.uuid,
          applicationBody(input.manifest, plan, false, attachDomain, force),
        ),
      );
    } catch (error) {
      if (!attachDomain || !isComposeNotLoaded(error)) {
        throw error;
      }
      // Until its first build loads the compose file, Coolify reports no domain and refuses to
      // set one. The create already sent it, so update without it.
      attachDomain = false;
      await plan.client.updateApplication(
        existing.uuid,
        applicationBody(input.manifest, plan, false, false),
      );
    }
    await pushEnv(plan.client, existing.uuid, envs);
    const deployment = await plan.client.startDeployment(existing.uuid);
    const crons = await syncCrons(plan, existing.uuid, deployment.deploymentUuid);
    const backup = await syncBackups(plan, database, storage, deployment.deploymentUuid);
    return {
      serviceUuid: existing.uuid,
      created: false,
      url: plan.publicUrl,
      domains: attachDomain ? [plan.publicUrl] : existing.domains,
      deploymentUuid: deployment.deploymentUuid,
      domainConflicts: conflicts,
      crons,
      database: database.change,
      backup,
    };
  }

  async lastDeployment(
    input: TargetDeployInput,
    applicationUuid: string,
  ): Promise<DeploymentSummary | null> {
    const [latest] = await this.clientFor(input).listDeployments(applicationUuid, 1);
    if (latest === undefined) {
      return null;
    }
    return {
      deploymentUuid: latest.deploymentUuid,
      status: knownStatus(latest.deploymentUuid, latest.status),
      createdAt: latest.createdAt,
    };
  }

  async startupDiagnostic(
    input: TargetDeployInput,
    applicationId: string,
    _deploymentId: string,
    timeoutMs: number,
  ) {
    const { serviceName } = readDeployFiles(input.cwd, input.manifest);
    return this.clientFor(input).startupDiagnostic(applicationId, serviceName, timeoutMs);
  }

  async deploymentStatus(
    input: TargetDeployInput,
    deploymentUuid: string,
  ): Promise<DeploymentState> {
    const state = await this.clientFor(input).deploymentStatus(deploymentUuid);
    return { ...state, status: knownStatus(deploymentUuid, state.status) };
  }

  async status(input: TargetDeployInput): Promise<TargetDeployResult> {
    const uuid = coolifyBlock(input.manifest).applicationUuid;
    if (uuid === null) {
      throw new DeployPrerequisiteError(
        "target.coolify.applicationUuid is not set. Deploy once so epsylon can save the application uuid.",
      );
    }
    const application = await this.clientFor(input).findApplication(uuid);
    if (application === null) {
      throw new DeployFailedError(
        `Coolify application ${uuid} was not found. Deploy again to create one from the git repository.`,
      );
    }
    return {
      serviceUuid: application.uuid,
      created: false,
      url: null,
      domains: application.domains,
      deploymentUuid: null,
      domainConflicts: [],
      crons: emptyCronSync(),
      database: null,
      backup: null,
    };
  }

  async drift(input: TargetDeployInput): Promise<DriftReport> {
    const uuid = coolifyBlock(input.manifest).applicationUuid;
    if (uuid === null) {
      throw new DeployPrerequisiteError(
        "target.coolify.applicationUuid is not set. Deploy once so epsylon can save the application uuid.",
      );
    }
    const client = this.clientFor(input);
    const application = await client.findApplication(uuid);
    if (application === null) {
      throw new DeployFailedError(`Coolify application ${uuid} was not found.`);
    }
    let serviceName = "app";
    try {
      serviceName = readDeployFiles(input.cwd, input.manifest).serviceName;
    } catch {
      // No generated Compose file here: the service name plan writes.
    }
    return computeDrift(client, input.manifest, input.env, application, serviceName);
  }

  async backup(input: TargetDeployInput): Promise<BackupStatus | null> {
    const databaseUuid = coolifyBlock(input.manifest).databaseUuid ?? null;
    if (databaseUuid === null || coolifyBlock(input.manifest).backup === undefined) {
      return null;
    }
    return backupStatus(this.clientFor(input), input.manifest, databaseUuid);
  }

  async database(input: TargetDeployInput): Promise<DatabaseStatus | null> {
    const uuid = coolifyBlock(input.manifest).databaseUuid ?? null;
    if (uuid === null) {
      return null;
    }
    const database = await this.clientFor(input).findDatabase(uuid);
    if (database === null) {
      throw new DeployFailedError(
        `Coolify database ${uuid} (target.coolify.databaseUuid) was not found.`,
      );
    }
    const { name, status, isPublic } = database;
    return { uuid: database.uuid, name, status, isPublic };
  }

  async serverHost(input: TargetDeployInput, applicationUuid: string): Promise<ServerHost> {
    const application = await this.clientFor(input).findApplication(applicationUuid);
    if (!application || application.uuid !== applicationUuid)
      return {
        source: "unavailable",
        host: "",
        note: "Check the application ID and Coolify read access.",
      };
    const ip = application.serverIp;
    if (ip !== null && !LOCAL_SERVER.test(ip)) {
      return { host: ip, source: "server" };
    }
    const apiUrl = resolveApiUrl(
      coolifyBlock(input.manifest).apiUrl,
      input.env.COOLIFY_URL,
      COOLIFY_NAMES,
    );
    return { host: new URL(apiUrl).hostname, source: "coolify-url" };
  }

  async cronTasks(input: TargetDeployInput, applicationUuid: string): Promise<CronTaskStatus[]> {
    return cronTaskStatuses(this.clientFor(input), applicationUuid);
  }

  private async prepare(input: TargetDeployInput): Promise<DeployPlan> {
    requireToken(input.env);
    resolveApiUrl(coolifyBlock(input.manifest).apiUrl, input.env.COOLIFY_URL, COOLIFY_NAMES);
    const files = readDeployFiles(input.cwd, input.manifest);
    const publicUrl = requirePublicUrl(input.env, COOLIFY_NAMES);
    if (input.verifyHealth && new URL(publicUrl).port)
      throw new DeployPrerequisiteError(
        "--probe requires a public COOLIFY_DOMAIN on HTTPS port 443.",
      );
    const envs = collectServiceEnv(input.manifest, input.env);
    const git = requireGitSource(input.env);
    const cronSpecs = cronTaskSpecs(input.manifest, files.serviceName);
    const backup = backupSpec(input.manifest);
    const client = this.clientFor(input);
    const projects = await client.listProjects();
    const servers = await client.listServers();
    return {
      client,
      serviceName: files.serviceName,
      composeYaml: files.composeYaml,
      publicUrl,
      repository: git.repository,
      createRepository: git.createRepository,
      branch: git.branch,
      privateKeyUuid: git.privateKeyUuid,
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
      applicationUuid: coolifyBlock(input.manifest).applicationUuid,
      envs,
      cronSpecs,
      postgres: input.manifest.database.postgres.detected,
      databaseUuid: coolifyBlock(input.manifest).databaseUuid ?? null,
      createDatabase: input.createDatabase === true,
      backup,
      kv: usesKv(input.manifest),
      kvPassword: blankToUndefined(input.env[KV_PASSWORD]),
    };
  }

  private clientFor(input: TargetDeployInput): CoolifyClient {
    const token = requireToken(input.env);
    const apiUrl = resolveApiUrl(
      coolifyBlock(input.manifest).apiUrl,
      input.env.COOLIFY_URL,
      COOLIFY_NAMES,
    );
    if (this.fetchImpl === undefined) {
      return new CoolifyClient({ apiUrl, token });
    }
    return new CoolifyClient({ apiUrl, token, fetch: this.fetchImpl });
  }
}

async function checkWorker(plan: DeployPlan, id: string) {
  const existing = await plan.client.findApplication(id);
  if (!existing)
    throw new MigrationSetupError(
      "Migration application missing. Clear target.coolify.migrationUuid to recreate it.",
    );
  checkCloneCredentials(id, existing.clonesWithDeployKey, plan.privateKeyUuid);
}

async function startMigrations(
  input: TargetDeployInput,
  plan: DeployPlan,
  database: DatabaseStep,
): Promise<string> {
  const { client } = plan;
  let id = coolifyBlock(input.manifest).migrationUuid;
  const body = applicationBody(input.manifest, plan, !id, false);
  body.name += "-migrations";
  body.docker_compose_location = `/${repositoryPath(input.manifest, MIGRATION_COMPOSE_PATH)}`;
  if (!id) {
    id = (await createApplication(plan, body)).uuid;
    input.migration?.saveId(id);
  } else {
    await checkWorker(plan, id);
    await client.updateApplication(id, body);
  }
  const envs: ServiceEnv[] = [
    {
      key: "EPSYLON_MIGRATION_RUN",
      value: randomUUID(),
      is_shown_once: false,
      is_buildtime: false,
    },
  ];
  const connection = await migrationConnection(
    client,
    coolifyBlock(input.manifest).migrationUuid,
    database,
  );
  if (connection) envs.push(connection);
  await pushEnv(client, id, envs);
  return (await client.startDeployment(id)).deploymentUuid;
}

async function migrationConnection(
  client: CoolifyClient,
  id: string | null | undefined,
  database: DatabaseStep,
): Promise<ServiceEnv | null> {
  const uuid = database.change?.uuid;
  if (!uuid) throw new MigrationSetupError("Migrations require a managed database.");
  const created = database.envs.find((env) => env.key === "DATABASE_URL");
  if (created) return { ...created, is_buildtime: false };
  if (
    !id ||
    !(await client.listEnvs(id)).some((env) => env.key === "DATABASE_URL" && env.value !== "")
  ) {
    const value = database.primary || (await client.internalDatabaseUrl(uuid));
    const url = value && URL.canParse(value) ? new URL(value) : null;
    if (
      !value ||
      !url ||
      !["postgres:", "postgresql:"].includes(url.protocol) ||
      url.hostname !== uuid ||
      !url.password
    ) {
      throw new MigrationSetupError(
        "Set the managed database's internal DATABASE_URL on the Coolify migrations application, then retry deploy.",
      );
    }
    return { key: "DATABASE_URL", value, is_shown_once: true, is_buildtime: false };
  }
  return null;
}

function applicationBody(
  manifest: ManifestV1,
  plan: DeployPlan,
  create: boolean,
  attachDomain: boolean,
  forceDomain = false,
): CoolifyApplicationBody {
  const body: CoolifyApplicationBody = {
    name: manifest.project.name,
    git_repository: create ? plan.createRepository : plan.repository,
    git_branch: plan.branch,
    build_pack: "dockercompose",
    base_directory: "/",
    docker_compose_location: `/${repositoryPath(manifest, COMPOSE_RELATIVE_PATH)}`,
  };
  if (manifest.database.migrations) body.is_auto_deploy_enabled = false;
  if (buildSecretNames(manifest).length) body.use_build_secrets = true;
  if (plan.postgres) {
    body.connect_to_docker_network = true;
  }
  if (create) {
    if (plan.privateKeyUuid !== undefined) {
      body.private_key_uuid = plan.privateKeyUuid;
    }
    body.project_uuid = plan.projectUuid;
    body.server_uuid = plan.serverUuid;
    body.autogenerate_domain = false;
    if (plan.environmentUuid !== undefined) {
      body.environment_uuid = plan.environmentUuid;
    } else {
      body.environment_name = plan.environmentName;
    }
  }
  if (attachDomain) {
    body.docker_compose_domains = [{ name: plan.serviceName, domain: plan.publicUrl }];
    if (forceDomain) {
      body.force_domain_override = true;
    }
  }
  return body;
}

/**
 * Sends a create or update. On a `409` domain conflict it stops with `DEPLOY_PREREQUISITE`
 * naming the other resources, unless `takeOver` is set: then it sends again with
 * `force_domain_override` and records the conflicts, because Coolify keeps routing the hostname
 * to the other resource too.
 */
async function withDomainPolicy<T>(
  plan: DeployPlan,
  takeOver: boolean,
  conflicts: string[],
  send: (force: boolean) => Promise<T>,
): Promise<T> {
  try {
    return await send(false);
  } catch (error) {
    if (!(error instanceof CoolifyDomainConflictError)) {
      throw error;
    }
    const others = error.conflicts.length > 0 ? error.conflicts : ["another Coolify resource"];
    if (!takeOver) {
      throw new DeployPrerequisiteError(
        `${plan.publicUrl} is already used: ${others.join("; ")}. Use another COOLIFY_DOMAIN, remove the hostname from that resource in Coolify, or rerun with --take-over-domain (Coolify then routes it to both until you remove it from the other one).`,
      );
    }
    conflicts.push(...others);
    return await send(true);
  }
}

async function createApplication(
  plan: DeployPlan,
  body: CoolifyApplicationBody,
): Promise<{ uuid: string }> {
  try {
    return await plan.client.createApplication(body);
  } catch (error) {
    if (
      plan.privateKeyUuid !== undefined &&
      error instanceof DeployFailedError &&
      error.message.startsWith("Coolify API 404")
    ) {
      throw new DeployPrerequisiteError(
        `${PRIVATE_KEY_ENV} ${plan.privateKeyUuid} is not a private key of this Coolify team. Add the key in Coolify (Keys & Tokens) and use its uuid.`,
      );
    }
    throw error;
  }
}

/**
 * Coolify fixes the clone credentials when it creates an application: `PATCH` cannot add or
 * remove a deploy key (ADR-0007). Stop before changing anything when the run does not match.
 */
function checkCloneCredentials(
  applicationUuid: string,
  clonesWithDeployKey: boolean,
  privateKeyUuid: string | undefined,
): void {
  if (privateKeyUuid !== undefined && !clonesWithDeployKey) {
    throw new DeployPrerequisiteError(
      `Coolify application ${applicationUuid} clones a public repository and cannot switch to a deploy key. Delete it in Coolify, or set target.coolify.applicationUuid to null, then deploy again to create one with ${PRIVATE_KEY_ENV}.`,
    );
  }
  if (privateKeyUuid === undefined && clonesWithDeployKey) {
    throw new DeployPrerequisiteError(
      `Coolify application ${applicationUuid} clones with a deploy key. Set ${PRIVATE_KEY_ENV} to deploy it.`,
    );
  }
}

/** Coolify's 422 for `docker_compose_domains` on an application whose compose is not loaded yet. */
function isComposeNotLoaded(error: unknown): boolean {
  return (
    error instanceof DeployFailedError &&
    error.message.startsWith("Coolify API 422") &&
    error.message.includes("without docker_compose_raw")
  );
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

/** The application exists even when a later call fails. The command saves this uuid. */
/**
 * Sync the scheduled tasks after the deployment started (ADR-0009). A failure names the
 * deployment, which keeps running; the next `deploy` finishes the sync.
 */
async function syncCrons(
  plan: DeployPlan,
  applicationUuid: string,
  deploymentUuid: string,
): Promise<CronSyncResult> {
  try {
    const tasks = await syncCronTasks(plan.client, applicationUuid, plan.cronSpecs);
    const warnings =
      plan.cronSpecs.length === 0
        ? []
        : timezoneWarnings(await plan.client.serverTimezone(plan.serverUuid));
    return { tasks, warnings };
  } catch (error) {
    const detail = error instanceof Error ? error.message : "request failed";
    const message = `Deployment ${deploymentUuid} started, but the scheduled tasks for vercel.crons were not synced: ${detail} Run epsylon deploy again to finish the sync.`;
    if (error instanceof DeployPrerequisiteError || isForbidden(error)) {
      throw new DeployPrerequisiteError(
        isForbidden(error)
          ? `${message} The Coolify token needs the deploy ability to create enabled scheduled tasks.`
          : message,
      );
    }
    throw new DeployFailedError(message);
  }
}

/**
 * Sync the backup schedule after the deployment started, like the cron tasks. A failure names the
 * deployment, which keeps running; the next `deploy` finishes the sync.
 */
async function syncBackups(
  plan: DeployPlan,
  database: DatabaseStep,
  storage: CoolifyS3Storage | null,
  deploymentUuid: string,
): Promise<BackupChange | null> {
  const databaseUuid = database.change?.uuid;
  if (plan.backup === null || storage === null || databaseUuid === undefined) {
    return null;
  }
  try {
    return await syncBackup(plan.client, databaseUuid, plan.backup, storage);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "request failed";
    throw new DeployFailedError(
      `Deployment ${deploymentUuid} started, but the backup schedule of database ${databaseUuid} was not synced: ${detail} Run epsylon deploy again to finish the sync.`,
    );
  }
}

function isForbidden(error: unknown): boolean {
  return error instanceof DeployFailedError && error.message.startsWith("Coolify API 403");
}

function rememberApplication(error: unknown, uuid: string): Error {
  const message = error instanceof Error ? error.message : "deploy failed";
  const withUuid = `${message} Coolify application ${uuid} was created.`;
  if (error instanceof DeployPrerequisiteError) {
    return new DeployPrerequisiteError(withUuid, uuid);
  }
  const failure = new DeployFailedError(withUuid, uuid);
  if (error instanceof DeployFailedError && error.diagnostic) failure.diagnostic = error.diagnostic;
  return failure;
}

/**
 * Check the saved Postgres (ADR-0011). Only null means a create is needed.
 */
async function readDatabase(
  manifest: ManifestV1,
  plan: DeployPlan,
  applicationUuid: string | null,
): Promise<DatabaseStep | null> {
  if (!plan.postgres) {
    return { change: null, envs: [], secret: null };
  }
  if (plan.databaseUuid !== null) {
    const database = await plan.client.findDatabase(plan.databaseUuid);
    if (database === null) {
      throw new DeployPrerequisiteError(
        `Coolify database ${plan.databaseUuid} (target.coolify.databaseUuid) was not found. Set it to null to create a new, empty database, then import your data (MIGRATION.md).`,
      );
    }
    if (database.isPublic) {
      throw new DeployPrerequisiteError(
        `Coolify database ${database.uuid} is public. Turn off "Make it publicly available" in Coolify, then deploy again.`,
      );
    }
    requirePostgresVersion(manifest, database.uuid, database.major);
    if (applicationUuid === null) {
      throw new DeployPrerequisiteError(
        `Coolify database ${database.uuid} exists but the application does not, and epsylon cannot read the database password to connect a new one. Set target.coolify.databaseUuid to null to create a new, empty database, or recreate the application in Coolify and set DATABASE_URL on it.`,
      );
    }
    const entries = new Map(
      (await plan.client.listEnvs(applicationUuid)).map(({ key, value }) => [key, value]),
    );
    const primary = entries.get("DATABASE_URL");
    if (primary === undefined || primary === "") {
      throw new DeployPrerequisiteError(
        `DATABASE_URL is missing from Coolify application ${applicationUuid}. Set it again from the connection details of database ${database.uuid} in Coolify, or set target.coolify.databaseUuid to null to create a new, empty database.`,
      );
    }
    // Locked values can be hidden even though the app receives them. In that case the
    // generated Compose file supplies the aliases from DATABASE_URL on the host.
    const missing = connectionVariableNames(manifest).filter(
      (name) => DIRECT_URL_NAMES.has(name) && (!entries.has(name) || entries.get(name) === ""),
    );
    const envs: ServiceEnv[] = [];
    let secret: string | null = null;
    if (missing.length && primary && URL.canParse(primary)) {
      const url = new URL(primary);
      if (
        ["postgres:", "postgresql:"].includes(url.protocol) &&
        url.hostname === database.uuid &&
        url.password
      ) {
        secret = url.password;
        for (const key of missing) envs.push({ key, value: primary, is_shown_once: true });
      }
    }
    if (missing.length && !envs.length) {
      const fallbacks = directUrlFallbacks(plan.composeYaml, plan.serviceName);
      const unavailable = missing.filter((name) => !fallbacks.includes(name));
      if (unavailable.length) {
        throw new DeployPrerequisiteError(
          `Coolify has no readable managed DATABASE_URL for ${unavailable.join(", ")}. Run epsylon plan and commit the generated Compose file to supply these aliases at runtime.`,
        );
      }
    }
    return { change: { uuid: database.uuid, action: "unchanged" }, envs, secret, primary };
  }
  if (applicationUuid !== null && !plan.createDatabase) {
    throw new DeployPrerequisiteError(
      `Coolify application ${applicationUuid} was deployed with Postgres inside its Compose file, so its data is in that volume. Epsylon 0.4 moves Postgres to a standalone Coolify database: follow "Move Postgres out of the Compose file" in .epsylon/MIGRATION.md, which runs epsylon deploy --create-database.`,
    );
  }
  return null;
}

async function createDatabase(manifest: ManifestV1, plan: DeployPlan): Promise<DatabaseStep> {
  const password = generateDatabasePassword();
  const created = await withSecretHidden(password, () =>
    plan.client.createPostgresDatabase(postgresBody(manifest, password, plan)),
  );
  return {
    change: { uuid: created.uuid, action: "created" },
    envs: connectionEnv(manifest, created.uuid, password),
    secret: password,
  };
}

/**
 * The Valkey password (#141): the one from the environment, or one generated once when the
 * application does not have it yet. Coolify keeps it; the Compose file only interpolates it.
 */
async function kvPasswordStep(
  plan: DeployPlan,
  applicationUuid: string | null,
): Promise<{ envs: ServiceEnv[]; secret: string | null }> {
  if (!plan.kv) {
    return { envs: [], secret: null };
  }
  if (plan.kvPassword !== undefined) {
    return {
      envs: [{ key: KV_PASSWORD, value: plan.kvPassword, is_shown_once: true }],
      secret: plan.kvPassword,
    };
  }
  if (applicationUuid !== null) {
    const keys = new Set((await plan.client.listEnvs(applicationUuid)).map((env) => env.key));
    if (keys.has(KV_PASSWORD)) {
      return { envs: [], secret: null };
    }
  }
  const password = generateDatabasePassword();
  return { envs: [{ key: KV_PASSWORD, value: password, is_shown_once: true }], secret: password };
}

function hideSecret<T>(secret: string | null, send: () => Promise<T>): Promise<T> {
  return secret === null ? send() : withSecretHidden(secret, send);
}

/** A database created by this run is saved by the command even when a later step fails. */
function rememberDatabase(error: unknown, change: DatabaseChange | null): unknown {
  if (
    change?.action === "created" &&
    (error instanceof DeployPrerequisiteError || error instanceof DeployFailedError)
  ) {
    error.databaseUuid = change.uuid;
    error.message = `${error.message} Coolify database ${change.uuid} was created.`;
  }
  return error;
}
