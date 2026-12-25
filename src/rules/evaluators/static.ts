import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { parse, YAMLParseError } from "yaml";
import { isSecretEnvName } from "../../detectors/env-scan.js";
import { manifestHost } from "../../manifest/host.js";
import type { ManifestV1 } from "../../manifest/schema.js";
import { loadThirdPartyCatalogue, type ThirdPartyPackage } from "../catalog.js";
import { type RuleResult, ruleResult } from "../result.js";
import type { RuleDefinition } from "../schema.js";
import { isEuDestination } from "./declared.js";

const COMPOSE_FILE = ".epsylon/docker-compose.yml";
const DATABASE_IMAGE = /(^|\/)(postgres|pgvector|redis|valkey|keydb)(:|@|$)/;
const PLAN_REMEDIATION = "Run epsylon plan.";

/** Compose may fall back to another variable. A literal default still needs review. */
const INTERPOLATION = /^\$\{[A-Za-z_][A-Za-z0-9_]*(?::-\$\{[A-Za-z_][A-Za-z0-9_]*\})?\}$/;
/** `scheme://user:password@`. A password that is only a `${NAME}` interpolation is not a value. */
const CREDENTIAL_URL =
  /[a-z][a-z0-9+.-]*:\/\/[^\s/@'"]+:(?!\$\{[A-Za-z_][A-Za-z0-9_]*\}@)[^\s/@'"]+@/i;
/** A URL whose only credential is an interpolation, such as `redis://default:${KV_PASSWORD}@kv`. */
const INTERPOLATED_CREDENTIAL_URL =
  /^[a-z][a-z0-9+.-]*:\/\/[^\s/@'"]*:\$\{[A-Za-z_][A-Za-z0-9_]*\}@[^\s'"]+$/i;
const ASSIGNMENT = /^\s*(?:export\s+)?["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*[:=]\s*(.*?)\s*$/;
const NON_SECRET_ATTRIBUTE = /_(USER|USERNAME|DB|DATABASE|HOST|PORT|SCHEMA)$/i;
const NON_SECRET_NAME = /^(PGHOST|PGPORT|PGUSER|PGDATABASE)$/i;

export interface EvaluationInput {
  cwd: string;
  manifest: ManifestV1;
  catalogue?: readonly ThirdPartyPackage[];
}

type StaticEvaluator = (rule: RuleDefinition, input: EvaluationInput) => RuleResult;

const evaluators: Record<string, StaticEvaluator> = {
  secretsNotInRepo,
  tlsPublicEntrypoints,
  databaseNotPublic,
  thirdPartyDataEu,
};

/** Runs rules whose evidence is `static`. */
export function evaluateStaticRules(
  rules: readonly RuleDefinition[],
  input: EvaluationInput,
): readonly RuleResult[] {
  return rules
    .filter((rule) => rule.evidence === "static")
    .map((rule) => evaluateStaticRule(rule, input));
}

export function evaluateStaticRule(rule: RuleDefinition, input: EvaluationInput): RuleResult {
  const evaluator = evaluators[rule.evaluator];
  if (evaluator === undefined) {
    throw new Error(`unknown static evaluator: ${rule.evaluator}`);
  }
  return evaluator(rule, input);
}

export function secretsNotInRepo(rule: RuleDefinition, input: EvaluationInput): RuleResult {
  const generated = join(input.cwd, ".epsylon");
  if (!existsSync(generated)) {
    return missingArtefacts(rule);
  }

  const files = [join(input.cwd, "epsylon.yaml"), ...listFiles(generated)];
  for (const file of files) {
    if (!existsSync(file)) {
      continue;
    }
    const finding = secretInFile(input.cwd, file);
    if (finding !== undefined) {
      return ruleResult(rule, "fail", finding);
    }
  }
  return ruleResult(rule, "pass", "No plaintext secrets in epsylon.yaml or .epsylon/.");
}

export function tlsPublicEntrypoints(rule: RuleDefinition, input: EvaluationInput): RuleResult {
  const compose = readCompose(input.cwd);
  if (compose.status !== "ok") {
    return unverifiable(rule, compose.message);
  }

  const exposed: string[] = [];
  for (const [name, service] of Object.entries(compose.services)) {
    const publicPorts = publishedPorts(service.ports).filter((port) => port.public);
    if (publicPorts.length === 0 || hasTls(service.labels, publicPorts)) {
      continue;
    }
    exposed.push(`${name} port ${publicPorts.map((port) => port.published).join(", ")}`);
  }
  if (exposed.length === 0) {
    return ruleResult(rule, "pass", "No public entrypoint is missing TLS.");
  }
  return ruleResult(rule, "fail", `Public entrypoint without TLS: ${exposed.join("; ")}.`);
}

export function databaseNotPublic(rule: RuleDefinition, input: EvaluationInput): RuleResult {
  const compose = readCompose(input.cwd);
  if (compose.status !== "ok") {
    return unverifiable(rule, compose.message);
  }

  const databases = Object.entries(compose.services).filter(([name, service]) =>
    isDatabaseService(name, service.image),
  );
  if (databases.length === 0) {
    if (input.manifest.database.postgres.detected) {
      return ruleResult(
        rule,
        "pass",
        manifestHost(input.manifest).id === "dokploy"
          ? "Postgres runs as a standalone Dokploy database that epsylon deploy creates with no external port (ADR-0012)."
          : "Postgres runs as a standalone Coolify database that epsylon deploy creates with is_public false (ADR-0011).",
      );
    }
    return ruleResult(rule, "not_applicable", "No database service in the Compose file.");
  }

  const exposed: string[] = [];
  for (const [name, service] of databases) {
    const ports = publishedPorts(service.ports).filter((port) => port.public);
    if (ports.length > 0) {
      exposed.push(`${name} port ${ports.map((port) => port.published).join(", ")}`);
    }
  }
  if (exposed.length === 0) {
    return ruleResult(rule, "pass", "The database is not published on a public port.");
  }
  return ruleResult(rule, "fail", `Database published on a public port: ${exposed.join("; ")}.`);
}

export function thirdPartyDataEu(rule: RuleDefinition, input: EvaluationInput): RuleResult {
  const packageJson = join(input.cwd, "package.json");
  if (!existsSync(packageJson)) {
    return unverifiable(rule, "package.json was not found.");
  }
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(packageJson, "utf8")) as unknown;
  } catch {
    return unverifiable(rule, "package.json is not valid JSON.");
  }
  const dependencies = dependencyNames(value);
  const catalogue = input.catalogue ?? loadThirdPartyCatalogue();
  const found = catalogue
    .flatMap(({ service, name, aliases, category, guidance }) => {
      const matches = [name, ...(aliases ?? [])].filter((pkg) => dependencies.has(pkg)).sort();
      if (matches.length === 0) return [];
      return [`  - ${service} via ${matches.join(", ")} (${category}). ${guidance}`];
    })
    .sort();
  const storage = objectStorageNote(input.manifest);
  const storageReview =
    "Verify the bucket location and set compliance.objectStorage.region to the actual region.";
  const suffix = storage.text === "" ? "" : ` ${storage.text}`;
  if (found.length === 0) {
    if (storage.outsideEu) return ruleResult(rule, "fail", storage.text, storageReview);
    return ruleResult(
      rule,
      "pass",
      `No matches in package.json. Only known packages in dependencies and devDependencies were checked. Other services may be present.${suffix}`,
    );
  }
  return ruleResult(
    rule,
    "fail",
    [
      `Known third-party packages found in package.json. Actual usage and service regions were not checked.${suffix}`,
      ...found,
    ].join("\n"),
    storage.outsideEu ? `${rule.remediation} ${storageReview}` : rule.remediation,
  );
}

/**
 * The bucket that replaces `@vercel/blob` (#142), from `compliance.objectStorage.region`. Empty
 * when the manifest has no such block.
 */
function objectStorageNote(manifest: EvaluationInput["manifest"]): {
  text: string;
  outsideEu: boolean;
} {
  const objectStorage = manifest.compliance.objectStorage;
  if (objectStorage === undefined) {
    return { text: "", outsideEu: false };
  }
  const region = objectStorage.region;
  if (region === null) {
    return {
      text: "Object storage region is not declared (compliance.objectStorage.region).",
      outsideEu: false,
    };
  }
  if (!isEuDestination(region)) {
    return { text: `Object storage region ${region} is not in the EU.`, outsideEu: true };
  }
  return { text: `Object storage is declared in ${region}, in the EU.`, outsideEu: false };
}

function missingArtefacts(rule: RuleDefinition): RuleResult {
  return unverifiable(rule, ".epsylon/ was not found.");
}

function unverifiable(rule: RuleDefinition, message: string): RuleResult {
  const remediation = message.includes(".epsylon/") ? PLAN_REMEDIATION : rule.remediation;
  return ruleResult(rule, "unverifiable", message, remediation);
}

function secretInFile(cwd: string, file: string): string | undefined {
  const buffer = readFileSync(file);
  if (buffer.includes(0)) {
    return undefined;
  }
  const text = buffer.toString("utf8");
  const display = relative(cwd, file).split(sep).join("/") || file;
  if (CREDENTIAL_URL.test(text)) {
    return `Connection string with credentials in ${display}.`;
  }
  for (const line of text.split("\n")) {
    const match = ASSIGNMENT.exec(line);
    const name = match?.[1];
    const rawValue = match?.[2];
    if (name === undefined || rawValue === undefined) {
      continue;
    }
    if (isPlaintextSecret(name, rawValue)) {
      return `Plaintext secret ${name} in ${display}.`;
    }
  }
  return undefined;
}

function isPlaintextSecret(name: string, rawValue: string): boolean {
  if (!/^[A-Z][A-Z0-9_]*$/.test(name)) {
    return false;
  }
  if (!isSecretEnvName(name) || NON_SECRET_ATTRIBUTE.test(name) || NON_SECRET_NAME.test(name)) {
    return false;
  }
  const value = unquote(rawValue.trim());
  if (
    value === "" ||
    value === "null" ||
    value === "~" ||
    INTERPOLATION.test(value) ||
    INTERPOLATED_CREDENTIAL_URL.test(value)
  ) {
    return false;
  }
  return true;
}

function unquote(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

interface PublishedPort {
  published: string;
  public: boolean;
}

interface ComposeService {
  image?: string;
  ports?: unknown;
  labels?: unknown;
}

function readCompose(
  cwd: string,
):
  | { status: "ok"; services: Record<string, ComposeService> }
  | { status: "missing"; message: string } {
  const generated = join(cwd, ".epsylon");
  if (!existsSync(generated)) {
    return { status: "missing", message: ".epsylon/ was not found." };
  }
  const filePath = join(cwd, COMPOSE_FILE);
  if (!existsSync(filePath)) {
    return { status: "missing", message: `${COMPOSE_FILE} was not found.` };
  }
  try {
    const value = parse(readFileSync(filePath, "utf8"), { uniqueKeys: true }) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return { status: "missing", message: `${COMPOSE_FILE} has no services.` };
    }
    const services = (value as { services?: unknown }).services;
    if (typeof services !== "object" || services === null || Array.isArray(services)) {
      return { status: "missing", message: `${COMPOSE_FILE} has no services.` };
    }
    return { status: "ok", services: services as Record<string, ComposeService> };
  } catch (error) {
    if (error instanceof YAMLParseError) {
      return { status: "missing", message: `${COMPOSE_FILE} is not valid YAML.` };
    }
    throw error;
  }
}

function publishedPorts(ports: unknown): PublishedPort[] {
  if (!Array.isArray(ports)) {
    return [];
  }
  const parsed: PublishedPort[] = [];
  for (const entry of ports) {
    const port = parsePort(entry);
    if (port !== undefined) {
      parsed.push(port);
    }
  }
  return parsed;
}

function parsePort(entry: unknown): PublishedPort | undefined {
  if (typeof entry === "string" || typeof entry === "number") {
    return parseShortPort(String(entry));
  }
  if (typeof entry !== "object" || entry === null) {
    return undefined;
  }
  const record = entry as { published?: unknown; host_ip?: unknown };
  if (record.published === undefined) {
    return undefined;
  }
  const hostIp = typeof record.host_ip === "string" ? record.host_ip : null;
  return { published: String(record.published), public: isPublic(hostIp) };
}

function parseShortPort(spec: string): PublishedPort | undefined {
  const parts = spec.split(":");
  if (parts.length === 1) {
    return { published: parts[0] ?? spec, public: true };
  }
  if (parts.length === 2) {
    return { published: parts[0] ?? spec, public: true };
  }
  const hostIp = parts[0] ?? "";
  const published = parts[1] ?? "";
  if (published === "") {
    return undefined;
  }
  return { published, public: isPublic(hostIp) };
}

function isPublic(hostIp: string | null): boolean {
  return hostIp === null || hostIp === "" || hostIp === "0.0.0.0" || hostIp === "::";
}

function hasTls(labels: unknown, ports: readonly PublishedPort[]): boolean {
  if (ports.every((port) => port.published === "443" || port.published === "8443")) {
    return true;
  }
  const text = labelText(labels);
  return /tls|https/i.test(text);
}

function labelText(labels: unknown): string {
  if (Array.isArray(labels)) {
    return labels.filter((label) => typeof label === "string").join("\n");
  }
  if (typeof labels === "object" && labels !== null) {
    return Object.entries(labels)
      .map(([key, value]) => `${key}=${typeof value === "string" ? value : ""}`)
      .join("\n");
  }
  return "";
}

/** Postgres, and the Redis-compatible stores (the generated `kv` Valkey service, #141). */
function isDatabaseService(name: string, image: string | undefined): boolean {
  if (/^(postgres|postgresql|db|kv|redis|valkey)$/i.test(name)) {
    return true;
  }
  return image !== undefined && DATABASE_IMAGE.test(image);
}

function dependencyNames(value: unknown): Set<string> {
  const names = new Set<string>();
  if (typeof value !== "object" || value === null) {
    return names;
  }
  const record = value as { dependencies?: unknown; devDependencies?: unknown };
  for (const field of [record.dependencies, record.devDependencies]) {
    if (typeof field !== "object" || field === null) {
      continue;
    }
    for (const name of Object.keys(field)) {
      names.add(name);
    }
  }
  return names;
}

function listFiles(directory: string): string[] {
  const files: string[] = [];
  const entries = readdirSync(directory, { withFileTypes: true, encoding: "utf8" });
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.isSymbolicLink()) {
      continue;
    }
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFiles(path));
      continue;
    }
    if (entry.isFile() && statSync(path).size <= 1_000_000) {
      files.push(path);
    }
  }
  return files;
}
