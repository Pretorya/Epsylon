import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, YAMLParseError } from "yaml";
import { manifestHost } from "../../manifest/host.js";
import { type RuleResult, ruleResult } from "../result.js";
import type { RuleDefinition } from "../schema.js";
import type { EvaluationInput } from "./static.js";

const PLAN_REMEDIATION = "Run epsylon plan.";
const COMPOSE_FILE = ".epsylon/docker-compose.yml";

/** ISO 3166-1 alpha-2 codes of EU member states. EEA and Switzerland are not included. */
const EU_MEMBERS = new Set([
  "AT",
  "BE",
  "BG",
  "HR",
  "CY",
  "CZ",
  "DK",
  "EE",
  "FI",
  "FR",
  "DE",
  "GR",
  "HU",
  "IE",
  "IT",
  "LV",
  "LT",
  "LU",
  "MT",
  "NL",
  "PL",
  "PT",
  "RO",
  "SK",
  "SI",
  "ES",
  "SE",
]);

type DeclaredEvaluator = (rule: RuleDefinition, input: EvaluationInput) => RuleResult;

const evaluators: Record<string, DeclaredEvaluator> = {
  dataVolumesIdentified,
  encryptionAtRest,
  backupsEu,
  hostingRegionEu,
  logRetentionBounded,
};

/** Runs rules whose evidence is `declared` or `mixed`. */
export function evaluateDeclaredRules(
  rules: readonly RuleDefinition[],
  input: EvaluationInput,
): readonly RuleResult[] {
  return rules
    .filter((rule) => rule.evidence === "declared" || rule.evidence === "mixed")
    .map((rule) => evaluateDeclaredRule(rule, input));
}

export function evaluateDeclaredRule(rule: RuleDefinition, input: EvaluationInput): RuleResult {
  const evaluator = evaluators[rule.evaluator];
  if (evaluator === undefined) {
    throw new Error(`unknown declared evaluator: ${rule.evaluator}`);
  }
  return evaluator(rule, input);
}

export function hostingRegionEu(rule: RuleDefinition, input: EvaluationInput): RuleResult {
  const region = input.manifest.compliance.hosting.region;
  if (region === null || region === "") {
    return ruleResult(rule, "unverifiable", "compliance.hosting.region is null.");
  }
  if (!EU_MEMBERS.has(region.toUpperCase())) {
    return ruleResult(rule, "fail", `Hosting region ${region} is not an EU member state.`);
  }
  return ruleResult(rule, "pass", `Hosting region ${region} is an EU member state.`);
}

/**
 * Declared by default. With a `backup` block for the host, `deploy` keeps the schedule and refuses to
 * sync it to a non-EU region (ADR-0011), so a pass rests on more than the declaration: `mixed`.
 * `check` stays offline and does not ask the host whether the schedule exists.
 */
export function backupsEu(rule: RuleDefinition, input: EvaluationInput): RuleResult {
  const destination = input.manifest.compliance.backup?.destinationRegion;
  const host = manifestHost(input.manifest);
  const managed = host.backup;
  if (destination === undefined || destination === null) {
    const message =
      managed === null
        ? "compliance.backup.destinationRegion is not set."
        : `${host.fields.backup} is set, but compliance.backup.destinationRegion is not: deploy refuses to sync the schedule.`;
    return ruleResult(rule, "unverifiable", message);
  }
  if (!isEuDestination(destination)) {
    return ruleResult(rule, "fail", `Backup destination ${destination} is not in the EU.`);
  }
  if (managed === null) {
    return ruleResult(
      rule,
      "pass",
      `Backup destination ${destination} is in the EU (declared; no ${host.fields.backup}, so epsylon does not manage the schedule).`,
    );
  }
  return ruleResult(
    rule,
    "pass",
    `epsylon deploy keeps a backup schedule (${managed.schedule}) to ${host.label} S3 storage ${managed.storage}, declared in ${destination}, in the EU.`,
    undefined,
    "mixed",
  );
}

export function logRetentionBounded(rule: RuleDefinition, input: EvaluationInput): RuleResult {
  const days = input.manifest.compliance.logging?.retentionDays;
  if (days === undefined || days === null) {
    return ruleResult(rule, "unverifiable", "compliance.logging.retentionDays is not set.");
  }
  return ruleResult(rule, "pass", `Log retention is ${days} days.`);
}

const ENCRYPTION_LABEL = {
  provider: "the hosting provider",
  host: "the server's disk encryption",
  application: "the application",
} as const;

/**
 * Declared only (ADR-0008): Epsylon cannot observe disk encryption from the repository.
 * A missing declaration is unverifiable, not a failure.
 */
export function encryptionAtRest(rule: RuleDefinition, input: EvaluationInput): RuleResult {
  const method = input.manifest.compliance.encryption?.atRest;
  if (method === undefined || method === null) {
    return ruleResult(rule, "unverifiable", "compliance.encryption.atRest is not set.");
  }
  if (method === "none") {
    return ruleResult(rule, "fail", "Data volumes are declared as not encrypted at rest.");
  }
  return ruleResult(
    rule,
    "pass",
    `Data volumes are declared as encrypted at rest by ${ENCRYPTION_LABEL[method]}.`,
  );
}

/**
 * Mixed: a named Compose volume identifies the data (static) and the rule's
 * evidence stays `mixed`. No extra compliance key exists in manifest v1.
 */
export function dataVolumesIdentified(rule: RuleDefinition, input: EvaluationInput): RuleResult {
  const compose = readCompose(input.cwd);
  if (compose.status !== "ok") {
    return ruleResult(rule, "unverifiable", compose.message, PLAN_REMEDIATION);
  }
  const { label: hostLabel } = manifestHost(input.manifest);
  const managedPostgres = input.manifest.database.postgres.detected;
  if (compose.databases.length === 0 && compose.namedVolumes.length === 0) {
    if (managedPostgres) {
      return ruleResult(
        rule,
        "pass",
        `Postgres data is in the volume of the standalone ${hostLabel} database kept by epsylon deploy (ADR-0011).`,
      );
    }
    return ruleResult(rule, "not_applicable", "No data service or named volume to identify.");
  }
  const unnamed = compose.databases.filter((service) => !service.hasNamedVolume);
  if (unnamed.length > 0) {
    const names = unnamed.map((service) => service.name).join(", ");
    return ruleResult(rule, "fail", `Database service without a named volume: ${names}.`);
  }
  const listed = compose.namedVolumes.join(", ");
  const postgresNote =
    managedPostgres && compose.databases.length === 0
      ? ` Postgres data is in the standalone ${hostLabel} database volume.`
      : "";
  return ruleResult(rule, "pass", `Named data volume: ${listed}.${postgresNote}`);
}

/**
 * An EU member state code, a region name starting with `eu-` or `europe`, or a provider region
 * that starts with an EU country code (`fr-par`, `nl-ams`, `pl-waw`, `de-fra`).
 */
export function isEuDestination(value: string): boolean {
  if (EU_MEMBERS.has(value.toUpperCase())) {
    return true;
  }
  const country = /^([a-z]{2})-/i.exec(value)?.[1];
  if (country !== undefined && EU_MEMBERS.has(country.toUpperCase())) {
    return true;
  }
  return /^(eu-|europe)/i.test(value);
}

interface DatabaseService {
  name: string;
  hasNamedVolume: boolean;
}

function readCompose(
  cwd: string,
):
  | { status: "ok"; databases: DatabaseService[]; namedVolumes: string[] }
  | { status: "missing"; message: string } {
  const generated = join(cwd, ".epsylon");
  if (!existsSync(generated)) {
    return { status: "missing", message: ".epsylon/ was not found." };
  }
  const filePath = join(cwd, COMPOSE_FILE);
  if (!existsSync(filePath)) {
    return { status: "missing", message: `${COMPOSE_FILE} was not found.` };
  }
  let value: unknown;
  try {
    value = parse(readFileSync(filePath, "utf8"), { uniqueKeys: true });
  } catch (error) {
    if (error instanceof YAMLParseError) {
      return { status: "missing", message: `${COMPOSE_FILE} is not valid YAML.` };
    }
    throw error;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { status: "missing", message: `${COMPOSE_FILE} has no services.` };
  }
  const record = value as { services?: unknown; volumes?: unknown };
  const namedVolumes = volumeNames(record.volumes);
  const services = record.services;
  if (typeof services !== "object" || services === null || Array.isArray(services)) {
    return { status: "ok", databases: [], namedVolumes };
  }
  const databases: DatabaseService[] = [];
  for (const [name, service] of Object.entries(services)) {
    if (!isDatabaseService(name, service)) {
      continue;
    }
    databases.push({ name, hasNamedVolume: serviceHasNamedVolume(service, namedVolumes) });
  }
  return { status: "ok", databases, namedVolumes };
}

function volumeNames(volumes: unknown): string[] {
  if (typeof volumes !== "object" || volumes === null || Array.isArray(volumes)) {
    return [];
  }
  return Object.keys(volumes);
}

/** Postgres, and the Redis-compatible stores (the generated `kv` Valkey service, #141). */
function isDatabaseService(name: string, service: unknown): boolean {
  if (/^(postgres|postgresql|db|kv|redis|valkey)$/i.test(name)) {
    return true;
  }
  if (typeof service !== "object" || service === null) {
    return false;
  }
  const image = (service as { image?: unknown }).image;
  return (
    typeof image === "string" && /(^|\/)(postgres|pgvector|redis|valkey|keydb)(:|@|$)/.test(image)
  );
}

function serviceHasNamedVolume(service: unknown, namedVolumes: readonly string[]): boolean {
  if (typeof service !== "object" || service === null) {
    return false;
  }
  const mounts = (service as { volumes?: unknown }).volumes;
  if (!Array.isArray(mounts)) {
    return false;
  }
  return mounts.some((mount) => isNamedMount(mount, namedVolumes));
}

function isNamedMount(mount: unknown, namedVolumes: readonly string[]): boolean {
  if (typeof mount === "string") {
    const source = mount.split(":")[0] ?? "";
    if (source.startsWith(".") || source.startsWith("/")) {
      return false;
    }
    return source.length > 0;
  }
  if (typeof mount !== "object" || mount === null) {
    return false;
  }
  const record = mount as { type?: unknown; source?: unknown };
  if (record.type === "bind") {
    return false;
  }
  return typeof record.source === "string" && namedVolumes.includes(record.source);
}
