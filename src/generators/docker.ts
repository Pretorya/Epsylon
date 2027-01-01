import { applicationVariables, DIRECT_URL_NAMES, isPostgresUrl } from "../manifest/environment.js";
import { manifestHost } from "../manifest/host.js";
import {
  DEFAULT_POSTGRES_MAJOR,
  isConditionalJob,
  postgresImage,
  postgresMajor,
} from "../manifest/postgres.js";
import { DEFAULT_NODE_MAJOR, type ManifestV1 } from "../manifest/schema.js";

/** Generated artefacts live here so the repo root stays the manifest only. */
export const MIGRATION_COMPOSE_PATH = ".epsylon/docker-compose.migrate.yml";
export const DOCKERFILE_RELATIVE_PATH = ".epsylon/Dockerfile";
export const COMPOSE_RELATIVE_PATH = ".epsylon/docker-compose.yml";
/** Postgres for a local run, layered over the main file. Coolify never reads it (ADR-0011). */
export const LOCAL_COMPOSE_RELATIVE_PATH = ".epsylon/docker-compose.local.yml";

/** From this major on, the Node.js image has neither Corepack nor Yarn. */
const NODE_WITHOUT_COREPACK = 25;
/** Bun when `stack.packageManagerVersion` is absent: a later Bun 1 reads the older lockfiles. */
const BUN_VERSION = "1";
/** Local Compose and standalone databases use the same credentials (ADR-0011). */
export const POSTGRES_USER = "epsylon";
export const POSTGRES_DB = "epsylon";
const APP_PORT = "3000";

/** Redis-compatible store generated for `@vercel/kv` (#141). */
export const KV_SERVICE = "kv";
export const KV_IMAGE = "valkey/valkey:8-alpine";
/** Secret for the Valkey service; `deploy` generates it once when the application lacks it. */
export const KV_PASSWORD = "KV_PASSWORD";
const KV_PORT = "6379";
/** URL the app reads; the password stays a Compose interpolation, never a value. */
const KV_URL_VALUE = `redis://default:\${${KV_PASSWORD}}@${KV_SERVICE}:${KV_PORT}`;

/**
 * `plan` generates the Valkey service while `@vercel/kv` is in the manifest, or `KV_URL` is a
 * variable. The second keeps it once the code moved to a Redis client and `@vercel/kv` left
 * `package.json`: `init --update` keeps variables it no longer detects (ADR-0010).
 */
export function usesKv(manifest: ManifestV1): boolean {
  return (
    manifest.vercel.vendorServices.some((service) => service.package === "@vercel/kv") ||
    manifest.environment.variables.some((variable) => variable.name === "KV_URL")
  );
}

/**
 * App variables that point at the Valkey service: `REDIS_URL` always, and `KV_URL` when the
 * manifest has it (Vercel's Redis URL). The Upstash REST names are left alone: Valkey has no REST.
 */
export function kvUrlNames(manifest: ManifestV1): string[] {
  if (!usesKv(manifest)) {
    return [];
  }
  const names = new Set(["REDIS_URL"]);
  if (manifest.environment.variables.some((variable) => variable.name === "KV_URL")) {
    names.add("KV_URL");
  }
  return [...names].sort();
}

/** Next.js inlines these into the bundle during `next build`, so they must exist at build time. */
const BUILD_TIME_PREFIX = "NEXT_PUBLIC_";

/**
 * Manifest variables passed to the image build. A `secret: true` name is never a build
 * argument: build arguments stay in the image history.
 */
export function buildTimeVariables(manifest: ManifestV1): string[] {
  return applicationVariables(manifest)
    .filter((variable) => variable.name.startsWith(BUILD_TIME_PREFIX) && !variable.secret)
    .map((variable) => variable.name);
}

/**
 * `build.context` of the app, from where each host resolves it. Coolify's project directory is the
 * repository root. Dokploy gives Compose none, so it is the file's own directory, `.epsylon/`
 * (ADR-0012).
 */
export function buildContext(manifest: ManifestV1): string {
  if (manifestHost(manifest).id === "coolify") return ".";
  return repositoryPath(manifest, ".epsylon")
    .split("/")
    .map(() => "..")
    .join("/");
}

/** Path in the Git clone, as opposed to a path relative to epsylon.yaml. */
export function repositoryPath(manifest: ManifestV1, file: string): string {
  const root = manifest.project.root;
  return root === "." ? file : `${root}/${file}`;
}

export interface GeneratedFile {
  relativePath: string;
  contents: string;
}

interface PackageManagerRecipe {
  copy: string;
  install: string;
  build: string;
  /**
   * Extra lines inserted at the start of both stages that run the package manager. They are the
   * same, so that both use one version, and BuildKit runs them once.
   */
  toolLines: string[];
}

export function nodeImage(stack: ManifestV1["stack"]) {
  return `node:${stack.nodeVersion ?? DEFAULT_NODE_MAJOR}-alpine`;
}

/**
 * Dockerfile and Compose for a Next.js app. On Coolify, Postgres is a standalone database that
 * `deploy` keeps (ADR-0011), so the main Compose file has the app only; when Postgres was
 * detected, a local file adds it for `docker compose`. Secret values are never written: every
 * sensitive setting is a Compose interpolation such as `${POSTGRES_PASSWORD}`.
 */
export function generateDockerFiles(manifest: ManifestV1): readonly GeneratedFile[] {
  const files: GeneratedFile[] = [
    { relativePath: DOCKERFILE_RELATIVE_PATH, contents: generateDockerfile(manifest) },
    { relativePath: COMPOSE_RELATIVE_PATH, contents: generateCompose(manifest) },
  ];
  if (manifest.database.migrations)
    files.push({
      relativePath: MIGRATION_COMPOSE_PATH,
      contents: generateMigrationCompose(manifest),
    });
  if (manifest.database.postgres.detected) {
    files.push({
      relativePath: LOCAL_COMPOSE_RELATIVE_PATH,
      contents: generateLocalCompose(manifestHost(manifest).label, postgresMajor(manifest)),
    });
  }
  return files;
}

/** Keep the commands shown before migration identical to the generated RUN instructions. */
export function imageRecipe(manifest: ManifestV1): PackageManagerRecipe {
  const recipe = packageManagerRecipe(manifest.stack);
  return manifest.project.root === "."
    ? recipe
    : { ...recipe, build: `pnpm --filter '{./${manifest.project.root}}...' run build` };
}

// Only the opt-in local build passes this variant to BuildKit on stdin.
// The value lives in a secret mount for the duration of a RUN, never an ARG or ENV.
export function generateDockerfile(manifest: ManifestV1, artifactProxy = false): string {
  const checkNode = artifactProxy
    ? `RUN node -e "const [major,minor]=process.versions.node.split('.').map(Number); if (!(major>=24 || major===22 && minor>=21)) throw Error('Unsupported Node version for artifact proxy')"\n`
    : "";
  const run = (command: string, extra = "") =>
    artifactProxy
      ? `RUN --mount=type=secret,id=EPSYLON_ARTIFACT_PROXY,env=HTTPS_PROXY,required=true ${extra}export HTTP_PROXY="$HTTPS_PROXY" http_proxy="$HTTPS_PROXY" https_proxy="$HTTPS_PROXY"${command.startsWith("apk ") ? "" : " NODE_USE_ENV_PROXY=1"} && ${command}`
      : `RUN ${extra}${command}`;
  const { stack } = manifest;
  const recipe = imageRecipe(manifest);
  const workspace = manifest.project.root !== ".";
  if (workspace && stack.packageManager !== "pnpm")
    throw new Error(
      "A nested project.root requires a pnpm workspace. Check stack.packageManager and run epsylon init --update.",
    );
  const prefix = workspace ? `${manifest.project.root}/` : "";
  const version =
    stack.nextVersion === null
      ? "# stack.nextVersion is null; set it in epsylon.yaml before building."
      : `# next@${stack.nextVersion}`;
  // One COPY per entry: a file and a directory then land at the same path.
  const installFiles = (stack.installFiles ?? []).map((file) => `COPY ${file} ./${file}`);
  const tool =
    recipe.toolLines.length === 0
      ? ""
      : `${recipe.toolLines.map((line) => (line.startsWith("RUN ") ? run(line.slice(4)) : line)).join("\n")}\n`;
  const buildArgs = buildTimeVariables(manifest);
  const privateNames = buildSecretNames(manifest);
  const mounts = privateNames
    .map((name) => `--mount=type=secret,id=${name},env=${name},required=true `)
    .join("");
  const migrations = manifest.database.migrations;
  // Local builds also see untracked files. Keep dotenv files and host build
  // products out of every source layer, including the migration job.
  const copy =
    "COPY --exclude=**/node_modules --exclude=**/.next --exclude=**/.turbo --exclude=**/.env* --exclude=.git . .";
  const dependencies = workspace ? copy : [`COPY ${recipe.copy} ./`, ...installFiles].join("\n");
  const builder = workspace
    ? "FROM deps AS builder"
    : `FROM base AS builder\n${tool}COPY --from=deps /app/node_modules ./node_modules\n${copy}`;
  const generate = workspace
    ? (stack.prismaGenerators ?? [])
        .map((dir) => `${run(`pnpm --dir ./${dir} exec prisma generate`)}\n`)
        .join("")
    : "";
  const command =
    migrations === "prisma"
      ? ["./node_modules/.bin/prisma", "migrate", "deploy"]
      : migrations === "drizzle"
        ? ["./node_modules/.bin/drizzle-kit", "migrate"]
        : migrations;
  const migrator = command
    ? `
FROM deps AS migrator
${workspace ? `WORKDIR /app/${manifest.project.root}` : copy}
CMD ${JSON.stringify(command)}
`
    : "";
  const args =
    buildArgs.length === 0
      ? ""
      : `# NEXT_PUBLIC_* values are inlined by next build: Compose passes them as build args.\n${buildArgs
          .map((name) => `ARG ${name}`)
          .join("\n")}\n`;

  return `# Generated by epsylon. Do not put secrets in this file.
# Requires output: "standalone" in next.config.
${version}
# packageManager: ${packageManagerLabel(stack)}
FROM ${nodeImage(stack)} AS base
${checkNode}${run("apk add --no-cache libc6-compat")}
WORKDIR /app

FROM base AS deps
${tool}${dependencies}
${run(recipe.install)}
${generate}${migrator}
${builder}
RUN mkdir -p ${prefix}public
ENV NEXT_TELEMETRY_DISABLED=1
${args}${mounts ? "ARG EPSYLON_BUILD_ID\n" : ""}${run(recipe.build, mounts)}

FROM base AS runner
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=${APP_PORT}
ENV HOSTNAME=0.0.0.0
RUN addgroup --system --gid 1001 nodejs \\
  && adduser --system --uid 1001 nextjs
COPY --from=builder /app/${prefix}public ./${prefix}public
COPY --from=builder --chown=nextjs:nodejs /app/${prefix}.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/${prefix}.next/static ./${prefix}.next/static
USER nextjs
EXPOSE ${APP_PORT}
CMD ["node", "${prefix}server.js"]
`;
}

export function buildSecretNames(manifest: ManifestV1): string[] {
  return applicationVariables(manifest)
    .filter((v) => v.build)
    .map((v) => v.name);
}

/** Detached compose up only succeeds once the one-shot service exits successfully. */
export function generateMigrationCompose(manifest: ManifestV1): string {
  const host = manifestHost(manifest).id;
  const names = new Set([
    "DATABASE_URL",
    ...manifest.database.postgres.hints.envVarNames,
    ...applicationVariables(manifest).map((v) => v.name),
  ]);
  // The reviewed tsx wrapper exits successfully without a URL. Require the
  // managed connection before Compose can start that job.
  const requiresUrl = isConditionalJob(manifest.database.migrations);
  const urls = renderMapping("environment", [...names].filter(isPostgresUrl), 6, () =>
    requiresUrl ? `\${DATABASE_URL:?Managed Postgres URL required}` : `\${DATABASE_URL}`,
  );
  return `# Generated by epsylon. Run in a separate Compose project.
services:
  migrate:
    build:
      context: ${buildContext(manifest)}
      dockerfile: ${repositoryPath(manifest, DOCKERFILE_RELATIVE_PATH)}
      target: migrator
${urls}
      EPSYLON_MIGRATION_RUN: \${EPSYLON_MIGRATION_RUN:-local}
    restart: "no"
  completed:
    build:
      context: ${buildContext(manifest)}
      dockerfile: ${repositoryPath(manifest, DOCKERFILE_RELATIVE_PATH)}
      target: base
    command: ["true"]
    depends_on:
      migrate:
        condition: service_completed_successfully
    restart: "no"
${host === "dokploy" ? "networks:\n  default:\n    external: true\n    name: dokploy-network\n" : ""}`;
}

/** Locked database URLs can still be resolved by Compose on the host. */
export function directUrlFallback(name: string): string {
  return `\${${name}:-\${DATABASE_URL}}`;
}

export function generateCompose(manifest: ManifestV1): string {
  const host = manifestHost(manifest);
  const kv = usesKv(manifest);
  const kvNames = new Set(kvUrlNames(manifest));
  const variables = applicationVariables(manifest);
  const required = new Set(variables.filter(({ required }) => required).map(({ name }) => name));
  const postgres = manifest.database.postgres;
  const aliases = postgres.detected
    ? postgres.hints.envVarNames.filter((name) => DIRECT_URL_NAMES.has(name))
    : [];
  const names = [...new Set([...variables.map(({ name }) => name), ...kvNames, ...aliases])].sort();
  // A bare key inherits a supplied Compose value and is removed when unresolved.
  // Interpolation would turn an absent optional setting into the empty string.
  const reference = (name: string) => (required.has(name) ? `\${${name}}` : undefined);
  const environment = renderMapping("environment", names, 6, (name) => {
    if (kvNames.has(name)) return KV_URL_VALUE;
    if (postgres.detected && DIRECT_URL_NAMES.has(name)) {
      return directUrlFallback(name);
    }
    return reference(name);
  });
  const buildArgs = buildTimeVariables(manifest);

  const secrets = buildSecretNames(manifest);
  const secretBlock = secrets.length
    ? `secrets:\n${secrets.map((name) => `  ${name}:\n    environment: ${name}\n`).join("")}`
    : "";
  if (secrets.length) buildArgs.push("EPSYLON_BUILD_ID");
  const app = [
    "  app:",
    "    build:",
    `      context: ${buildContext(manifest)}`,
    `      dockerfile: ${repositoryPath(manifest, DOCKERFILE_RELATIVE_PATH)}`,
    renderMapping("args", buildArgs, 8, reference),
    secrets.length ? `      secrets: ${JSON.stringify(secrets)}` : "",
    // The host's proxy reaches the container on the internal network; host-published
    // ports make tls-public-entrypoints fail until Traefik labels exist in git.
    "    expose:",
    `      - "${APP_PORT}"`,
    environment,
    kv
      ? ["    depends_on:", `      ${KV_SERVICE}:`, "        condition: service_healthy"].join("\n")
      : "",
    "    restart: unless-stopped",
  ]
    .filter((line) => line !== "")
    .join("\n");

  const postgresNote = manifest.database.postgres.detected
    ? `# On ${host.label}, Postgres is a standalone database kept by epsylon deploy (ADR-0011).\n# For a local run, add -f .epsylon/docker-compose.local.yml.\n`
    : "";
  if (!kv) {
    return `# Generated by epsylon. Do not put secrets in this file.
${postgresNote}${secretBlock}services:
${app}
`;
  }
  // No published port: only the app's Compose network reaches it, and it asks for a password
  // because connect_to_docker_network also puts it on the destination network (ADR-0011).
  return `# Generated by epsylon. Do not put secrets in this file.
${postgresNote}${secretBlock}services:
${app}
  ${KV_SERVICE}:
    image: ${KV_IMAGE}
    command: ["valkey-server", "--requirepass", "\${${KV_PASSWORD}}", "--appendonly", "yes"]
    environment:
      REDISCLI_AUTH: \${${KV_PASSWORD}}
    volumes:
      - kv-data:/data
    healthcheck:
      test: ["CMD", "valkey-cli", "ping"]
      interval: 5s
      timeout: 5s
      retries: 10
    restart: unless-stopped
volumes:
  kv-data:
`;
}

/** Postgres and the app's dependency on it, for `docker compose -f main -f local`. */
export function generateLocalCompose(hostLabel: string, major = DEFAULT_POSTGRES_MAJOR): string {
  // The official 18+ image places PGDATA in a versioned subdirectory of this volume.
  const mount = major >= 18 ? "/var/lib/postgresql" : "/var/lib/postgresql/data";
  return `# Generated by epsylon. Local run only: ${hostLabel} reads docker-compose.yml, where Postgres
# is a standalone ${hostLabel} database (ADR-0011). Do not put secrets in this file.
services:
  app:
    depends_on:
      postgres:
        condition: service_healthy
  postgres:
    image: ${postgresImage(major)}
    environment:
      POSTGRES_USER: ${POSTGRES_USER}
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}
      POSTGRES_DB: ${POSTGRES_DB}
    volumes:
      - postgres-data:${mount}
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U ${POSTGRES_USER} -d ${POSTGRES_DB}"]
      interval: 5s
      timeout: 5s
      retries: 10
    restart: unless-stopped
volumes:
  postgres-data:
`;
}

/** Compose mapping. A missing value leaves the key without an interpolation. */
function renderMapping(
  key: string,
  names: readonly string[],
  indent: number,
  value: (name: string) => string | undefined,
): string {
  if (names.length === 0) {
    return "";
  }
  const pad = " ".repeat(indent);
  const lines = names.map((name) => {
    const expression = value(name);
    return `${pad}${name}:${expression === undefined ? "" : ` ${expression}`}`;
  });
  return `${" ".repeat(indent - 2)}${key}:\n${lines.join("\n")}`;
}

/** `pnpm 10`, or the name alone when the manifest has no version. */
export function packageManagerLabel(stack: ManifestV1["stack"]): string {
  const { packageManager, packageManagerVersion } = stack;
  return packageManagerVersion === undefined
    ? packageManager
    : `${packageManager} ${packageManagerVersion}`;
}

export function packageManagerRecipe(stack: ManifestV1["stack"]): PackageManagerRecipe {
  const { packageManagerVersion: version } = stack;
  const hasCorepack =
    Number.parseInt(stack.nodeVersion ?? `${DEFAULT_NODE_MAJOR}`, 10) < NODE_WITHOUT_COREPACK;
  switch (stack.packageManager) {
    case "pnpm": {
      const copy = "package.json pnpm-lock.yaml";
      if (version === undefined && hasCorepack) {
        return {
          copy,
          install: "corepack enable && pnpm install --frozen-lockfile",
          // corepack runs in deps only; enable again before build in the builder stage.
          build: "corepack enable && pnpm run build",
          toolLines: [],
        };
      }
      // Not through package.json#packageManager: pnpm 12 then finds its lockfile out of date.
      return {
        copy,
        install: "pnpm install --frozen-lockfile",
        build: "pnpm run build",
        toolLines: [`RUN npm install -g ${version === undefined ? "pnpm" : `pnpm@${version}`}`],
      };
    }
    case "yarn": {
      const copy = "package.json yarn.lock";
      const corepack = hasCorepack
        ? "corepack enable"
        : "npm install -g corepack && corepack enable";
      if (version === undefined && hasCorepack) {
        return {
          copy,
          install: `${corepack} && yarn install --frozen-lockfile`,
          build: "yarn build",
          toolLines: [],
        };
      }
      const prepare =
        version === undefined ? "" : ` && corepack prepare yarn@${version} --activate`;
      return {
        copy,
        install: "yarn install --frozen-lockfile",
        build: "yarn build",
        toolLines: [`RUN ${corepack}${prepare}`],
      };
    }
    case "bun":
      return {
        copy: "package.json bun.lock*",
        install: "bun install --frozen-lockfile",
        build: "bun run build",
        toolLines: [
          `COPY --from=oven/bun:${version ?? BUN_VERSION}-alpine /usr/local/bin/bun /usr/local/bin/bun`,
        ],
      };
    case "npm":
      return {
        copy: stack.installFiles?.includes("npm-shrinkwrap.json")
          ? "package.json"
          : "package.json package-lock.json",
        install: "npm ci",
        build: "npm run build",
        toolLines: npmLines(version),
      };
    case "unknown":
      return {
        copy: "package.json",
        install: "npm install",
        build: "npm run build",
        toolLines: npmLines(version),
      };
  }
}

/** npm comes with Node.js; another version is installed only when the manifest asks for one. */
function npmLines(version: string | undefined): string[] {
  return version === undefined ? [] : [`RUN npm install -g npm@${version}`];
}
