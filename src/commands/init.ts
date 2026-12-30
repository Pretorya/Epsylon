import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Command } from "commander";
import { inspectDatabase } from "../detectors/database.js";
import { scanEnv } from "../detectors/env-scan.js";
import { detectEnvironment } from "../detectors/environment.js";
import { mergeFragments } from "../detectors/merge.js";
import { migrationMessage, migrationRisks, migrationTools } from "../detectors/migrations.js";
import {
  detectStack,
  toolchainInput,
  UNSUPPORTED_STACK,
  UnsupportedStackError,
  workspaceApps,
} from "../detectors/stack.js";
import { acceptsNodeVersion, acceptsPackageManagerVersion } from "../detectors/toolchain.js";
import { detectVercel, hasVercelTs, vercelConfigReadable } from "../detectors/vercel.js";
import type { ProgramIO } from "../io.js";
import {
  MANIFEST_FILENAME,
  parseManifestYaml,
  writeManifestFields,
  writeManifestFile,
} from "../manifest/document.js";
import { ManifestValidationError, manifestIssuesToErrors } from "../manifest/errors.js";
import { HOST_IDS, type HostId, manifestHost } from "../manifest/host.js";
import { MANIFEST_SCHEMA_VERSION, type ManifestV1, manifestV1Schema } from "../manifest/schema.js";
import { type ManifestChange, type ManifestKept, updateManifest } from "../manifest/update.js";
import type { JsonObject } from "../output/json.js";
import { EXIT_ERROR, EXIT_SUCCESS, writeJsonEnvelope } from "../output/json.js";
import { buildDiagnostics, buildMessages } from "./build-inputs.js";
import { installDiagnostics } from "./install.js";
import { runNextConfig } from "./next-config.js";
import { MANIFEST_MISSING } from "./plan.js";
import { stepByName } from "./steps.js";

/** JSON envelope code when `epsylon.yaml` is already present and `--force` was not passed. */
export const MANIFEST_EXISTS = "MANIFEST_EXISTS";

interface InitOptions {
  json?: boolean;
  force?: boolean;
  update?: boolean;
  dryRun?: boolean;
  fixNext?: boolean;
  apply?: string;
  /** Host to write in the manifest, as typed on the command line. */
  target?: string;
  cwd?: string;
}

export function registerInit(program: Command, io: ProgramIO): void {
  program
    .command(stepByName("init").name)
    .description(stepByName("init").description)
    .option("--json", "print machine-readable JSON output")
    .option("--force", "overwrite an existing epsylon.yaml")
    .option("--update", "refresh an existing epsylon.yaml from the repository, keeping your edits")
    .option("--dry-run", "preview --update or --fix-next without writing")
    .option("--fix-next", "preview only the Next.js standalone configuration changes")
    .option("--apply <preview-id>", "apply the reviewed --fix-next changes")
    .option(
      "--target <host>",
      `host to deploy to: ${HOST_IDS.join(" or ")} (default: coolify, or with --force the host already in epsylon.yaml)`,
    )
    .option("--cwd <path>", "analyse another directory", process.cwd())
    .action((options: InitOptions) => {
      process.exitCode = runInit(options, io);
    });
}

/**
 * Detect the repo, validate, and write `epsylon.yaml`. An existing file is left untouched without
 * `--force`, or merged with `--update` (ADR-0010).
 */
export function runInit(options: InitOptions, io: ProgramIO): number {
  const cwd = resolve(options.cwd ?? process.cwd());
  const filePath = join(cwd, MANIFEST_FILENAME);
  const manifestPath = displayPath(filePath);
  const json = options.json === true;

  if (options.fixNext) {
    if (
      options.force ||
      options.update ||
      options.target !== undefined ||
      (options.dryRun && options.apply !== undefined)
    )
      return fail(
        io,
        json,
        "INIT_FAILED",
        "Use --fix-next separately from manifest options and choose either --dry-run or --apply.",
      );
    return runNextConfig(cwd, json, options.apply, io);
  }
  if (options.apply !== undefined)
    return fail(io, json, "INIT_FAILED", "--apply requires --fix-next.");
  if (options.dryRun === true && options.update !== true) {
    return fail(io, json, "INIT_FAILED", "--dry-run requires --update or --fix-next.");
  }
  if (options.update === true && options.force === true) {
    return fail(io, json, "INIT_FAILED", "--update and --force cannot be used together.");
  }
  if (options.update === true && options.target !== undefined) {
    return fail(
      io,
      json,
      "INIT_FAILED",
      "--update keeps the target of epsylon.yaml, so it cannot be used with --target.",
    );
  }
  const requested = HOST_IDS.find((id) => id === options.target);
  if (options.target !== undefined && requested === undefined) {
    return fail(
      io,
      json,
      "INIT_FAILED",
      `Unknown host "${options.target}". --target takes ${HOST_IDS.join(" or ")}.`,
    );
  }
  if (options.update === true) {
    return runUpdate(cwd, filePath, manifestPath, options.dryRun === true, json, io);
  }

  if (existsSync(filePath) && options.force !== true) {
    const message = `${manifestPath} already exists. Re-run with --update to refresh it, or --force to replace it.`;
    return fail(io, json, MANIFEST_EXISTS, message);
  }

  try {
    const apps = workspaceApps(cwd);
    if (apps.length) {
      if (json) writeJsonEnvelope(io, { command: "init", status: "success", data: { apps } });
      else {
        const target = requested ? ` --target ${requested}` : "";
        io.writeOut("Next.js apps in this pnpm workspace. Choose one to initialise:\n");
        for (const app of apps) io.writeOut(`  epsylon init --cwd ${app}${target}\n`);
      }
      return EXIT_SUCCESS;
    }
    const { manifest, unsupported, tools, buildInputs } = buildManifest(
      cwd,
      requested ?? existingHost(filePath),
    );
    writeManifestFile(filePath, manifest);
    const install = installDiagnostics(cwd, manifest, tools);
    const warnings = detectionWarnings(cwd, manifest, unsupported);
    warnings.push(...install.warnings);
    const risks = migrationRisks(cwd);
    warnings.push(...risks.map(migrationMessage));
    const diagnostics = buildDiagnostics(buildInputs, manifest);
    warnings.push(...buildMessages(diagnostics));
    if (json) {
      const data: JsonObject = { manifestPath, ...install.data };
      if (risks.length) data.migrationRisks = risks;
      if (diagnostics.length) data.buildInputs = diagnostics;
      if (warnings.length > 0) {
        data.warnings = warnings;
      }
      writeJsonEnvelope(io, { command: "init", status: "success", data });
    } else {
      io.writeOut(`Wrote ${manifestPath}\n`);
      io.writeOut(`${install.summary}\n`);
      for (const warning of warnings) {
        io.writeErr(`warning: ${warning}\n`);
      }
    }
    return EXIT_SUCCESS;
  } catch (error) {
    return failWith(io, json, error);
  }
}

/** `init --update`: merge fresh detection into the existing manifest (ADR-0010). */
function runUpdate(
  cwd: string,
  filePath: string,
  manifestPath: string,
  dryRun: boolean,
  json: boolean,
  io: ProgramIO,
): number {
  if (!existsSync(filePath)) {
    const message = `${manifestPath} was not found. Run epsylon init first.`;
    return fail(io, json, MANIFEST_MISSING, message);
  }

  try {
    const source = readFileSync(filePath, "utf8");
    const existing = parseManifestYaml(source);
    const readable = vercelConfigReadable(cwd);
    const {
      manifest: detected,
      tools,
      unsupported,
      urlOnly,
      buildInputs,
    } = buildManifest(cwd, manifestHost(existing).id);
    if (unsupported.length && existing.database.migrations) {
      return fail(
        io,
        json,
        "INIT_FAILED",
        `${unsupported.join(" and ")} detected. Managed migrations are not supported. Set database.migrations to null and database.postgres.detected to false before running epsylon init --update again.`,
      );
    }
    // A previous manual opt-out must survive the same ambiguous URL on refresh.
    const previous = existing.database.postgres;
    if (urlOnly && !previous.detected && previous.hints.envVarNames.includes("DATABASE_URL")) {
      detected.database.postgres.detected = false;
      delete detected.database.migrations;
    }
    const { dir, pkg } = tools;
    const update = updateManifest(existing, detected, {
      vercelConfigReadable: readable,
      acceptsVersion: (field, version) => {
        return field === "nodeVersion"
          ? acceptsNodeVersion(pkg, version)
          : acceptsPackageManagerVersion(dir, pkg, existing.stack.packageManager, version);
      },
      fileExists: (path) => existsSync(join(dir, path)),
    });
    const parsed = manifestV1Schema.safeParse(update.manifest);
    if (!parsed.success) {
      throw new ManifestValidationError(manifestIssuesToErrors(parsed.error.issues));
    }
    const pending = update.changedPaths.length > 0;
    if (pending && !dryRun) {
      writeManifestFields(filePath, source, parsed.data, update.changedPaths);
    }

    const install = installDiagnostics(cwd, parsed.data, tools);
    const warnings = detectionWarnings(cwd, parsed.data, unsupported);
    warnings.push(...install.warnings);
    const risks = migrationRisks(cwd);
    warnings.push(...risks.map(migrationMessage));
    const diagnostics = buildDiagnostics(buildInputs, parsed.data);
    warnings.push(...buildMessages(diagnostics));
    if (!previous.detected && parsed.data.database.postgres.detected) {
      warnings.push(
        "Postgres was detected. If this is wrong, set database.postgres.detected to false and database.migrations to null before running epsylon plan.",
      );
    }
    if (!readable && !hasVercelTs(cwd) && hasVercelJsonData(existing)) {
      warnings.push(
        "vercel.json is missing or not valid JSON; vercel.crons and vercel.routing were kept as they are.",
      );
    }
    for (const item of update.kept) {
      warnings.push(`${item.path} ${item.item} is no longer detected; kept in ${manifestPath}.`);
    }

    if (json) {
      const data: JsonObject = {
        manifestPath,
        updated: pending && !dryRun,
        ...install.data,
        dryRun,
        ...(diagnostics.length ? { buildInputs: diagnostics } : {}),
        ...(risks.length ? { migrationRisks: risks } : {}),
        changes: update.changes.map(changeToJson),
        kept: update.kept.map((item: ManifestKept) => ({ path: item.path, item: item.item })),
      };
      if (warnings.length > 0) {
        data.warnings = warnings;
      }
      writeJsonEnvelope(io, { command: "init", status: "success", data });
    } else {
      const heading = !pending
        ? `${manifestPath} is up to date`
        : dryRun
          ? `Would update ${manifestPath}`
          : `Updated ${manifestPath}`;
      io.writeOut(`${heading}\n`);
      io.writeOut(`${install.summary}\n`);
      for (const change of update.changes) {
        io.writeOut(`  ${formatChange(change)}\n`);
      }
      for (const warning of warnings) {
        io.writeErr(`warning: ${warning}\n`);
      }
    }
    return EXIT_SUCCESS;
  } catch (error) {
    return failWith(io, json, error);
  }
}

function hasVercelJsonData(manifest: ManifestV1): boolean {
  const { crons, routing } = manifest.vercel;
  return (
    crons.length > 0 ||
    routing.redirects.length > 0 ||
    routing.headers.length > 0 ||
    (routing.rewrites?.length ?? 0) > 0
  );
}

function changeToJson(change: ManifestChange): JsonObject {
  const data: JsonObject = { path: change.path, action: change.action };
  if (change.item !== undefined) {
    data.item = change.item;
  }
  if (change.from !== undefined) {
    data.from = change.from;
  }
  if (change.to !== undefined) {
    data.to = change.to;
  }
  return data;
}

function formatChange(change: ManifestChange): string {
  const symbol = change.action === "added" ? "+" : change.action === "removed" ? "-" : "~";
  if (change.item !== undefined) {
    return `${symbol} ${change.path} ${change.item}`;
  }
  if (change.from !== undefined && change.to !== undefined) {
    return `${symbol} ${change.path} ${String(change.from)} -> ${String(change.to)}`;
  }
  const value = change.to ?? change.from;
  if (value !== undefined) {
    return `${symbol} ${change.path} ${String(value)}`;
  }
  return `${symbol} ${change.path}`;
}

function failWith(io: ProgramIO, json: boolean, error: unknown): number {
  if (error instanceof UnsupportedStackError) {
    return fail(io, json, UNSUPPORTED_STACK, error.message, error.detectedFramework);
  }
  if (error instanceof ManifestValidationError) {
    if (json) {
      writeJsonEnvelope(io, { command: "init", status: "error", errors: error.errors });
    } else {
      io.writeErr(`${error.errors.map((item) => item.message).join("\n")}\n`);
    }
    return EXIT_ERROR;
  }
  const message = error instanceof Error ? error.message : "init failed";
  return fail(io, json, "INIT_FAILED", message);
}

/** The host of the manifest `--force` replaces, so that it does not change by accident. */
function existingHost(filePath: string): HostId {
  try {
    return manifestHost(parseManifestYaml(readFileSync(filePath, "utf8"))).id;
  } catch {
    return "coolify";
  }
}

const EMPTY_TARGETS: Readonly<Record<HostId, ManifestV1["target"]>> = {
  coolify: { coolify: { apiUrl: null, teamSlug: null, applicationUuid: null } },
  dokploy: { dokploy: { apiUrl: null, composeId: null } },
};

export function buildManifest(
  cwd: string,
  host: HostId,
  git?: string | null,
  review?: Parameters<typeof scanEnv>[1],
) {
  const tools = toolchainInput(cwd);
  const stack = detectStack(cwd, tools, git);
  const usage = scanEnv(cwd, review);
  const { database, unsupported, urlOnly } = inspectDatabase(cwd, usage);
  const draft = mergeFragments(
    stack,
    { database },
    detectEnvironment(cwd, usage),
    detectVercel(cwd),
    {
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      compliance: { hosting: { region: null } },
      target: EMPTY_TARGETS[host],
    },
  );
  const parsed = manifestV1Schema.safeParse(draft);
  if (!parsed.success) {
    throw new ManifestValidationError(manifestIssuesToErrors(parsed.error.issues));
  }
  return {
    manifest: withObjectStorage(withCronSecret(parsed.data)),
    tools,
    unsupported,
    urlOnly,
    buildInputs: usage.buildInputs,
    databaseQueries: usage.databaseQueries,
  };
}

/**
 * Vercel sends `Authorization: Bearer $CRON_SECRET` to cron routes, and the host's scheduled tasks do
 * the same (ADR-0009), so declare it as an optional secret when there are crons.
 */
function withCronSecret(manifest: ManifestV1): ManifestV1 {
  const variables = manifest.environment.variables;
  if (
    manifest.vercel.crons.length === 0 ||
    variables.some((variable) => variable.name === "CRON_SECRET")
  ) {
    return manifest;
  }
  const withSecret = [...variables, { name: "CRON_SECRET", required: false, secret: true }].sort(
    (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  return { ...manifest, environment: { ...manifest.environment, variables: withSecret } };
}

/** S3 settings the app reads once `@vercel/blob` is replaced (#142). Keys are secrets. */
export const OBJECT_STORAGE_VARIABLES = [
  { name: "S3_ACCESS_KEY_ID", required: false, secret: true },
  { name: "S3_BUCKET", required: false, secret: false },
  { name: "S3_ENDPOINT", required: false, secret: false },
  { name: "S3_PUBLIC_URL", required: false, secret: false },
  { name: "S3_REGION", required: false, secret: false },
  { name: "S3_SECRET_ACCESS_KEY", required: false, secret: true },
] as const;

/**
 * With `@vercel/blob`, declare the S3 variables of its replacement and ask where the bucket is
 * (`compliance.objectStorage.region`, null until the user sets it). Existing names are kept.
 */
function withObjectStorage(manifest: ManifestV1): ManifestV1 {
  if (!manifest.vercel.vendorServices.some((service) => service.package === "@vercel/blob")) {
    return manifest;
  }
  const known = new Set(manifest.environment.variables.map((variable) => variable.name));
  const variables = [
    ...manifest.environment.variables,
    ...OBJECT_STORAGE_VARIABLES.filter((variable) => !known.has(variable.name)).map((v) => ({
      ...v,
    })),
  ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return {
    ...manifest,
    environment: { ...manifest.environment, variables },
    compliance: {
      ...manifest.compliance,
      objectStorage: manifest.compliance.objectStorage ?? { region: null },
    },
  };
}

export function detectionWarnings(
  cwd: string,
  manifest: ManifestV1,
  unsupported: string[],
): string[] {
  const { stack } = manifest;
  const warnings: string[] = [];
  if (hasVercelTs(cwd)) {
    warnings.push(
      "vercel.ts was not evaluated. Crons, redirects, headers and rewrites may be missing. Review vercel.crons and vercel.routing in epsylon.yaml. Only vercel.json is imported, and --update preserves existing entries while vercel.ts is present.",
    );
  }
  if (unsupported.length)
    warnings.push(
      `${unsupported.join(" and ")} detected. This database is not supported by Epsylon. Managed Postgres and automatic migrations are disabled. Keep database.postgres.detected false and configure the database separately.`,
    );
  if (
    manifest.database.postgres.detected &&
    manifest.database.migrations === undefined &&
    migrationTools(cwd).length > 1
  )
    warnings.push(
      "Both Prisma and Drizzle migrations found. Choose database.migrations in epsylon.yaml.",
    );
  if (manifest.database.prismaAccelerate) {
    warnings.push(
      "Prisma Accelerate detected. The generated Postgres URL needs a direct Prisma client. See MIGRATION.md after running epsylon plan.",
    );
  }
  if (stack.packageManager === "unknown") {
    warnings.push("Package manager was not detected; set stack.packageManager in epsylon.yaml.");
  }
  if (stack.nextVersion === null) {
    warnings.push("Next.js version was not detected; set stack.nextVersion in epsylon.yaml.");
  }
  return warnings;
}

function fail(
  io: ProgramIO,
  json: boolean,
  code: string,
  message: string,
  detectedFramework?: string,
): number {
  if (json) {
    const envelope = {
      command: "init",
      status: "error" as const,
      errors: [{ code, message }],
      ...(detectedFramework === undefined ? {} : { data: { detectedFramework } }),
    };
    writeJsonEnvelope(io, envelope);
  } else {
    io.writeErr(`${message}\n`);
  }
  return EXIT_ERROR;
}

function displayPath(filePath: string): string {
  const fromCwd = relative(process.cwd(), filePath);
  if (fromCwd.startsWith("..") || isAbsolute(fromCwd)) {
    return filePath;
  }
  return fromCwd.split(sep).join("/");
}
