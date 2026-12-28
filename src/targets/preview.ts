import {
  buildSecretNames,
  buildTimeVariables,
  COMPOSE_RELATIVE_PATH,
  repositoryPath,
} from "../generators/docker.js";
import type { ManifestV1 } from "../manifest/schema.js";
import { CRON_TASK_PREFIX } from "./crons.js";

type Action = "create" | "update" | "unchanged" | "delete" | "unknown";

export type PreviewChange = {
  resource:
    | "application"
    | "environment"
    | "build"
    | "database"
    | "migration"
    | "domain"
    | "backup"
    | "cron";
  action: Action;
  detail: string;
  variables?: string[];
};

export type DeployPreview = {
  serverId: string | null;
  environment: string;
  changes: PreviewChange[];
  warnings: string[];
};

/** Build a new, serializable description. Never return the plan, API objects,
 * Git credentials, Compose text, commands or environment bindings. */
export function applicationChanges(
  manifest: ManifestV1,
  options: {
    applicationId: string | null;
    workerId: string | null;
    domain: string;
    attachDomain: boolean;
    variables: string[];
    writeEnvironment: boolean;
  },
): PreviewChange[] {
  const { applicationId, workerId, domain, attachDomain, writeEnvironment } = options;
  const variables = [...options.variables];
  const action = applicationId ? "update" : "create";
  const secrets = buildSecretNames(manifest);
  const build = [...buildTimeVariables(manifest), ...secrets];
  if (secrets.length) {
    build.push("EPSYLON_BUILD_ID");
    variables.push("EPSYLON_BUILD_ID");
  }
  const changes: PreviewChange[] = [];
  if (manifest.database.migrations) {
    changes.push(
      {
        resource: "migration",
        action: workerId ? "update" : "create",
        detail: `${manifest.database.migrations} worker${workerId ? ` ${workerId}` : ""} before web rollout`,
        variables: ["DATABASE_URL", "EPSYLON_MIGRATION_RUN"],
      },
      {
        resource: "migration",
        action: "unknown",
        detail: "Pending migrations require a database connection.",
      },
    );
  }
  changes.push(
    {
      resource: "application",
      action,
      detail: `${manifest.project.name}${applicationId ? ` (${applicationId})` : ""} and deploy`,
    },
    {
      resource: "build",
      action,
      detail: repositoryPath(manifest, COMPOSE_RELATIVE_PATH),
      variables: build,
    },
    {
      resource: "environment",
      action: writeEnvironment || secrets.length ? action : "unchanged",
      detail: "Application variables",
      variables: [...new Set(variables)],
    },
    { resource: "domain", action: attachDomain ? "create" : "unchanged", detail: domain },
  );
  return changes;
}

export function cronChanges(plan: {
  wanted: readonly {
    spec: { path: string; schedule?: string; cronExpression?: string };
    action: Action;
  }[];
  stale: readonly { name: string }[];
}): PreviewChange[] {
  const changes: PreviewChange[] = plan.wanted.map(({ spec, action }) => ({
    resource: "cron",
    action,
    detail: `${spec.path.split(/[?#]/)[0]} (${spec.schedule ?? spec.cronExpression})`,
  }));
  for (const task of plan.stale) {
    const path = task.name.slice(CRON_TASK_PREFIX.length).split(/[?#]/)[0];
    changes.push({
      resource: "cron",
      action: "delete",
      detail: path && /^\/[\w./-]*$/.test(path) ? path : "Stale managed task",
    });
  }
  return changes;
}

export function backupChanges(
  plan: { kept: unknown; changed: boolean; duplicates: unknown[] },
  detail: string,
): PreviewChange[] {
  const changes: PreviewChange[] = [
    {
      resource: "backup",
      action: !plan.kept ? "create" : plan.changed ? "update" : "unchanged",
      detail,
    },
  ];
  for (const _ of plan.duplicates)
    changes.push({ resource: "backup", action: "delete", detail: `Duplicate for ${detail}` });
  return changes;
}
