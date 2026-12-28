import { dokployBlock } from "../../manifest/host.js";
import type { ManifestV1 } from "../../manifest/schema.js";
import {
  backupScheduleDrift,
  cronDrift,
  domainDrift,
  invalidBackup,
  missingDatabase,
  variableDrift,
} from "../drift.js";
import { blankToUndefined, publicHttpsUrl } from "../inputs.js";
import { postgresVersionDrift } from "../postgres.js";
import type { DriftItem, DriftReport, ResourcePlacement } from "../target.js";
import { type BackupSpec, backupSpec, ownBackups } from "./backups.js";
import type { DokployPostgres, DokploySchedule } from "./client.js";
import { scheduleDifferences, scheduleSpecs } from "./crons.js";
import { DOKPLOY_DOMAIN, DOKPLOY_NAMES } from "./inputs.js";

/** What `status --drift` read from Dokploy. Variables by name only. */
export interface DokployState {
  placements: readonly ResourcePlacement[];
  variables: ReadonlySet<string>;
  domains: readonly string[];
  schedules: readonly DokploySchedule[];
  /** The saved database, or `null` when there is none or it is gone. */
  database: DokployPostgres | null;
}

/** `status --drift` (#143, ADR-0012): `epsylon.yaml` compared with the Dokploy application. */
export function computeDrift(
  manifest: ManifestV1,
  env: NodeJS.ProcessEnv,
  state: DokployState,
  serviceName: string,
): DriftReport {
  const items = variableDrift(manifest, state.variables);
  const skipped: string[] = [];
  for (const {
    resource,
    id,
    expectedServerId,
    observedServerId,
    unverifiable,
  } of state.placements) {
    if (unverifiable)
      skipped.push(`${resource} ${id} server metadata unverifiable. ${unverifiable}`);
    if (observedServerId !== undefined && observedServerId !== expectedServerId)
      items.push({
        kind: "server-mismatch",
        item: id,
        expectedServerId,
        observedServerId,
        detail: `${resource} ${id} expected ${expectedServerId ?? "local"}, observed ${observedServerId ?? "local"}.`,
      });
  }
  const domain = blankToUndefined(env[DOKPLOY_DOMAIN]);
  if (domain === undefined) {
    skipped.push(`domains: ${DOKPLOY_DOMAIN} is not set, so there is no expected hostname`);
  } else {
    items.push(
      ...domainDrift(publicHttpsUrl(domain, DOKPLOY_DOMAIN), state.domains, DOKPLOY_NAMES),
    );
  }
  const tasks = state.schedules.map((schedule) => ({ ...schedule, disabledReason: null }));
  items.push(...cronDrift(scheduleSpecs(manifest, serviceName), tasks, scheduleDifferences));
  if (
    manifest.database.postgres.detected &&
    (state.database || !dokployBlock(manifest).postgresId)
  ) {
    items.push(...databaseDrift(manifest, state.database));
  }
  return { items, skipped };
}

function databaseDrift(manifest: ManifestV1, database: DokployPostgres | null): DriftItem[] {
  if (database === null) {
    return [missingDatabase(manifest)];
  }
  const items = postgresVersionDrift(manifest, database.id, database.major);
  if (database.externalPort !== null) {
    items.push({
      kind: "database-public",
      item: database.id,
      detail: `Dokploy database ${database.id} is published on port ${database.externalPort}.`,
    });
  }
  let spec: BackupSpec | null;
  try {
    spec = backupSpec(manifest);
  } catch (error) {
    return [...items, invalidBackup(manifest, error)];
  }
  if (spec === null) {
    return items;
  }
  const [schedule] = ownBackups(database, spec.destinationId);
  if (schedule === undefined) {
    items.push({
      kind: "backup-missing",
      item: spec.destinationId,
      detail: `No backup schedule of database ${database.id} uploads to ${spec.destinationId}.`,
    });
    return items;
  }
  const changes: string[] = [];
  if (schedule.schedule !== spec.schedule) {
    changes.push(`schedule ${schedule.schedule}, not ${spec.schedule}`);
  }
  if (schedule.keepLatestCount !== spec.keepLast) {
    changes.push(`keeps ${schedule.keepLatestCount ?? "all"} dumps, not ${spec.keepLast}`);
  }
  return [...items, ...backupScheduleDrift(schedule.id, schedule.enabled, changes)];
}
