import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { migrationRisks } from "../detectors/migrations.js";
import { existingLockfiles } from "../detectors/toolchain.js";
import { workspaceRoot } from "../detectors/workspace.js";
import { mergeEnv, parseDotenv } from "../env-file.js";
import {
  buildSecretNames,
  buildTimeVariables,
  DOCKERFILE_RELATIVE_PATH,
  generateDockerFiles,
  usesKv,
} from "../generators/docker.js";
import { MANIFEST_FILENAME, readManifestFile } from "../manifest/document.js";
import { applicationVariables, isPostgresUrl } from "../manifest/environment.js";
import type { ManifestV1 } from "../manifest/schema.js";
import { connectionVariableNames } from "../targets/postgres.js";
import { BuildError } from "./docker.js";

function invalid(message: string): never {
  throw new BuildError("PLAN_INVALID", message);
}

function regular(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() && stat.nlink === 1;
}

function readPlan(app: string) {
  const path = join(app, MANIFEST_FILENAME);
  if (!regular(path))
    invalid("Expected a regular epsylon.yaml. Run epsylon init in the application directory.");
  const manifest = readManifestFile(path);
  const context = workspaceRoot(app);
  if (
    (relative(context, app).split(sep).join("/") || ".") !== manifest.project.root ||
    !regular(join(app, "package.json")) ||
    !regular(join(context, "package.json")) ||
    (context !== app && !regular(join(context, "pnpm-workspace.yaml")))
  )
    invalid(
      "Check project.root and the workspace member. Run epsylon init --update and epsylon plan in the app directory.",
    );
  if (
    /[\r\n\\]/.test(manifest.stack.nextVersion ?? "") ||
    manifest.stack.installFiles?.some(
      (file) =>
        file.startsWith("-") ||
        file
          .split("/")
          .some((part) => part === "." || !part || part.startsWith(".env") || part === ".git") ||
        realpathSync(join(context, file)) !== join(context, file),
    )
  )
    invalid("Check stack.nextVersion and stack.installFiles before regenerating the plan.");
  const manager = manifest.stack.packageManager;
  if (
    manager !== "unknown" &&
    !existingLockfiles(context).some(
      (lock) =>
        lock.manager === manager &&
        regular(join(context, lock.file)) &&
        (manager !== "npm" ||
          lock.file ===
            (manifest.stack.installFiles?.includes("npm-shrinkwrap.json")
              ? "npm-shrinkwrap.json"
              : "package-lock.json")),
    )
  )
    invalid(
      "Missing or unsafe root lockfile. Check the package manager and run epsylon init --update and epsylon plan.",
    );
  if (migrationRisks(app).length)
    invalid(
      "Resolve install or build migration hooks with epsylon fix --migrations and rerun epsylon plan.",
    );
  verifyPlanFiles(app, manifest);
  return { manifest, context, dockerfile: join(app, DOCKERFILE_RELATIVE_PATH) };
}

export function verifyPlanFiles(app: string, manifest: ManifestV1) {
  if (!lstatSync(join(app, ".epsylon"), { throwIfNoEntry: false })?.isDirectory())
    invalid("Missing or unsafe .epsylon directory. Run epsylon plan.");
  for (const file of generateDockerFiles(manifest)) {
    const path = join(app, file.relativePath);
    if (!regular(path) || readFileSync(path, "utf8").replaceAll("\r\n", "\n") !== file.contents)
      invalid(
        `${file.relativePath} is missing, unsafe or stale. Review epsylon.yaml and run epsylon plan.`,
      );
  }
}

function fileValues({ context, manifest }: ReturnType<typeof readPlan>, file?: string) {
  if (file === undefined) return {};
  try {
    const path = realpathSync(resolve(file));
    const rel = relative(context, path);
    if (
      !regular(path) ||
      (!isAbsolute(rel) &&
        !rel.startsWith(`..${sep}`) &&
        (!basename(path).startsWith(".env") ||
          manifest.stack.installFiles?.some((entry) =>
            rel.startsWith(entry.split("/").join(sep) + sep),
          )))
    )
      throw new Error();
    return Object.fromEntries(parseDotenv(readFileSync(path, "utf8"), "--env-file"));
  } catch {
    throw new BuildError(
      "INPUT_INVALID",
      "Use a regular dotenv file outside the build context or named .env* inside it. Check its syntax.",
    );
  }
}

function databaseKey(name: string) {
  return (
    isPostgresUrl(name) ||
    /^(?:PG(?:HOST(?:ADDR)?|PORT|USER|PASSWORD|DATABASE|SERVICE|SSLMODE|PASSFILE)|POSTGRES(?:QL)?_|(?:.*_)?(?:DB|DATABASE)_(?:URL|URI|HOST|PORT|NAME|USER|PASSWORD|CONNECTION))/i.test(
      name,
    )
  );
}

const external = /(?:postgres(?:ql)?|prisma(?:\+postgres)?|mysql|mongodb(?:\+srv)?):\/\//i;

function checkSmoke(manifest: ManifestV1, sources: NodeJS.ProcessEnv[]) {
  if (manifest.database.prismaAccelerate || usesKv(manifest))
    throw new BuildError(
      "SMOKE_UNSUPPORTED",
      "Smoke supports a standalone app with optional direct PostgreSQL. Check Prisma Accelerate and Valkey settings.",
    );

  if (
    sources.some((source) =>
      Object.entries(source).some(
        ([key, value]) => value && (databaseKey(key) || external.test(value)),
      ),
    ) ||
    (Array.isArray(manifest.database.migrations) &&
      manifest.database.migrations.some((arg) => external.test(arg)))
  )
    throw new BuildError(
      "EXTERNAL_DATABASE",
      "Remove database connection settings from the shell, --env-file and migration command. Smoke only uses disposable PostgreSQL.",
    );
}

export function prepareBuild(cwd: string, smoke: boolean, env: NodeJS.ProcessEnv, file?: string) {
  const plan = readPlan(realpathSync(cwd));
  const { manifest } = plan;
  const values = fileValues(plan, file);
  if (smoke) checkSmoke(manifest, [env, values]);
  const inputs = mergeEnv(env, values);
  const args = buildTimeVariables(manifest);
  const secrets = buildSecretNames(manifest);
  const build: Record<string, string> = Object.create(null);
  const runtime: Record<string, string> = Object.create(null);
  const managed = new Set(connectionVariableNames(manifest));
  const missing: string[] = [];
  for (const { name, required, secret } of applicationVariables(manifest)) {
    const compiled = args.includes(name) || secrets.includes(name);
    if (!smoke && !compiled) continue;
    if (databaseKey(name)) {
      if (
        compiled ||
        !manifest.database.postgres.detected ||
        !(managed.has(name) || isPostgresUrl(name))
      )
        throw new BuildError(
          "EXTERNAL_DATABASE",
          "Database connections are supported only at runtime with managed PostgreSQL.",
        );
      continue;
    }
    const value = inputs[name];
    if (!value) {
      if (required || secrets.includes(name)) missing.push(name);
      continue;
    }
    if (
      (secret && args.includes(name)) ||
      /^(?:DOCKER_|BUILDX_|BUILDKIT_|LD_|DYLD_|PATH$|HOME$|SYSTEMROOT$|XDG_RUNTIME_DIR$)/i.test(
        name,
      )
    )
      throw new BuildError(
        "INPUT_INVALID",
        `Unsafe Docker input name ${name}. Review environment.variables.`,
      );
    if (compiled && external.test(value))
      throw new BuildError(
        "EXTERNAL_DATABASE",
        "Remove database URLs from public arguments and build secrets.",
      );
    if (compiled) build[name] = value;
    if (smoke) runtime[name] = value;
  }
  if (missing.length)
    throw new BuildError("INPUT_MISSING", `Set ${missing.join(", ")} in the shell or --env-file.`);
  return { ...plan, args, secrets, build, runtime };
}

export type LocalPlan = ReturnType<typeof prepareBuild>;
