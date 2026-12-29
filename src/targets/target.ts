import type { ManifestV1 } from "../manifest/schema.js";
import type { Clock } from "./clock.js";
import type { Diagnostic, ReadDiagnostic } from "./failures.js";
import type { DeployPreview } from "./preview.js";

export interface TargetDeployInput {
  /** Persist a new resource before the host starts configuring it. */
  saveResourceId?: (kind: "application" | "database", id: string) => void;
  migration?: { clock: Clock; deadline: number; saveId: (id: string) => void };
  cwd: string;
  manifest: ManifestV1;
  env: NodeJS.ProcessEnv;
  /**
   * Attach the public hostname even when another resource already uses it. What the host then
   * does is in {@link Target.sharedDomainNote}. Off by default.
   */
  takeOverDomain?: boolean;
  /**
   * Create the standalone Postgres for an application deployed before 0.4, whose data is still
   * in the Compose volume (ADR-0011). Off by default: `deploy` stops instead.
   */
  createDatabase?: boolean;
  /**
   * How long `deploy` looks for the id of the deployment it started, on a host that does not
   * return it (ADR-0012). 30 seconds by default; `--wait` raises it.
   */
  deploymentIdTimeoutSeconds?: number;
  /** Check that the selected public URL can be verified with the HTTPS probe. */
  verifyHealth?: boolean;
}

export interface DatabaseChange {
  /** Saved in the manifest, at `fields.database` of `manifestHost()`. */
  uuid: string;
  action: "created" | "unchanged";
}

export interface BackupChange {
  /** Reported schedule state alone cannot establish whether the scheduler ran. */
  executionWarning?: string;
  /** The schedule Epsylon keeps (ADR-0011). */
  uuid: string;
  /** Id of the host's S3 storage it uploads to. */
  storage: string;
  schedule: string;
  action: "created" | "updated" | "unchanged";
  /** Uuids of second schedules to the same storage, deleted by this run. */
  deleted: readonly string[];
}

export interface BackupStatus {
  /** Reported schedule state alone cannot establish whether the scheduler ran. */
  executionWarning?: string;
  /** `null` when the storage or the schedule is not found on the host. */
  uuid: string | null;
  storage: string;
  schedule: string | null;
  enabled: boolean | null;
  /** Newest execution, or `null` when it never ran. */
  lastRun: {
    status: string;
    size: number | null;
    createdAt: string | null;
    /** S3 object key of the dump: the server path without its leading `/`, for a restore. */
    key: string | null;
  } | null;
}

/** One difference between `epsylon.yaml` and the deployed application (#143). */
export interface DriftItem {
  kind:
    | "server-mismatch"
    | "variable-missing"
    | "domain-missing"
    | "domain-extra"
    | "cron-missing"
    | "cron-changed"
    | "cron-extra"
    | "cron-disabled"
    | "database-missing"
    | "database-public"
    | "database-version"
    | "backup-invalid"
    | "backup-missing"
    | "backup-changed"
    | "backup-disabled";
  /** The variable name, hostname, cron path, uuid or storage concerned. Never a value. */
  item: string;
  detail: string;
  expectedServerId?: string | null;
  observedServerId?: string | null;
}

/** Only an explicit null means local. Missing metadata is reported separately. */
export interface ResourcePlacement {
  resource: "application" | "database" | "migration";
  id: string;
  expectedServerId: string | null;
  observedServerId?: string | null;
  unverifiable?: string;
}

export interface DriftReport {
  items: readonly DriftItem[];
  /** Checks that could not run, and why. */
  skipped: readonly string[];
}

export interface DatabaseStatus {
  uuid: string;
  name: string;
  /** The host's own status, such as Coolify's `running:healthy`, or `null`. */
  status: string | null;
  isPublic: boolean;
}

export interface TargetDeployResult {
  placements?: readonly ResourcePlacement[];
  /** Application id, saved at `fields.application` of `manifestHost()`. */
  serviceUuid: string;
  /** True when this call created the application. An update of an existing uuid is false. */
  created: boolean;
  /** HTTPS URL requested for this deploy. `status` has no domain field and returns null. */
  url: string | null;
  domains: readonly string[];
  /**
   * Deployment started after the environment variables were sent.
   * `null` from `status`, which does not deploy, and when the host had not started it yet.
   */
  deploymentUuid: string | null;
  /**
   * Other resources on the same hostname, when `takeOverDomain` attached it
   * anyway. Empty otherwise.
   */
  domainConflicts: readonly string[];
  /** Scheduled tasks synced from `vercel.crons` (ADR-0009). Empty from `status`. */
  crons: CronSyncResult;
  /** The standalone Postgres (ADR-0011), or `null` when Postgres was not detected or from `status`. */
  database: DatabaseChange | null;
  /** The backup schedule (ADR-0011), or `null` without a `backup` block or from `status`. */
  backup: BackupChange | null;
}

export interface ServerHost {
  host: string;
  /** `server`: the server's address. `<host>-url`: the API's host, when it runs the apps itself. */
  source: "server" | "coolify-url" | "dokploy-url" | "unavailable";
  note?: string;
}

export interface CronTaskChange {
  path: string;
  schedule: string;
  taskUuid: string;
  action: "created" | "updated" | "unchanged" | "deleted";
}

export interface CronSyncResult {
  tasks: readonly CronTaskChange[];
  warnings: readonly string[];
}

export interface CronTaskStatus {
  path: string;
  schedule: string;
  taskUuid: string;
  enabled: boolean;
  consecutiveFailures: number;
  disabledReason: string | null;
  /** Status of the newest run, or `null` when it never ran. */
  lastRun: string | null;
}

/** Deployment states, named after Coolify's. Another host maps its own to these (ADR-0012). */
export type DeploymentStatus =
  | "queued"
  | "in_progress"
  | "finished"
  | "failed"
  | "cancelled-by-user"
  | "skipped";

export interface DeploymentState {
  status: DeploymentStatus;
  /** Fixed guidance only, never provider text. */
  diagnostic?: Diagnostic;
  /** Optional log read, deferred until the caller has recorded the deployment status. */
  readDiagnostic?: ReadDiagnostic;
}

export interface DeploymentSummary {
  deploymentUuid: string;
  status: DeploymentStatus;
  /** As the host reports it (ISO 8601), or `null` when absent. */
  createdAt: string | null;
}

/**
 * Deployment host. Commands get theirs from `createTarget()` and never name an implementation
 * (ADR-0001, ADR-0012).
 */
export interface Target {
  /** What the host does with a hostname attached to two resources, for a warning. */
  readonly sharedDomainNote: string;
  /**
   * Problems with the settings that do not stop a deploy, such as an API reached over plain http.
   * No call to the host. Throws `DEPLOY_PREREQUISITE` when the API URL is not set.
   */
  warnings(input: TargetDeployInput): string[];
  /** Check local inputs and that the token can see a project and a server. Does not deploy. */
  validate(input: TargetDeployInput): Promise<void>;
  preview(input: TargetDeployInput): Promise<DeployPreview>;
  deploy(input: TargetDeployInput): Promise<TargetDeployResult>;
  /** Read the application saved in the manifest. */
  status(input: TargetDeployInput, options?: { drift?: boolean }): Promise<TargetDeployResult>;
  /** Most recent deployment of the application, or `null` when it has none. */
  lastDeployment(
    input: TargetDeployInput,
    applicationUuid: string,
  ): Promise<DeploymentSummary | null>;
  /**
   * Host whose addresses the application's public hostname should resolve to: the server's
   * address on the host, or the API URL's host when the server is the host's own machine.
   */
  serverHost(input: TargetDeployInput, applicationUuid: string): Promise<ServerHost>;
  /** Epsylon's scheduled tasks on the application, with their last run. */
  cronTasks(input: TargetDeployInput, applicationUuid: string): Promise<CronTaskStatus[]>;
  /** The database saved in the manifest, or `null` when there is none. */
  database(input: TargetDeployInput): Promise<DatabaseStatus | null>;
  /** Epsylon's backup schedule and its newest run, or `null` without a backup block or database. */
  backup(input: TargetDeployInput): Promise<BackupStatus | null>;
  /** Differences between the manifest and the application, read only (#143). */
  drift(input: TargetDeployInput): Promise<DriftReport>;
  /** A single optional log read. Only fixed diagnostic descriptions may leave the target. */
  startupDiagnostic(
    input: TargetDeployInput,
    applicationId: string,
    deploymentId: string,
    timeoutMs: number,
  ): Promise<Diagnostic | undefined>;
  /** Read the state of one deployment started by `deploy`. */
  deploymentStatus(input: TargetDeployInput, deploymentUuid: string): Promise<DeploymentState>;
}
