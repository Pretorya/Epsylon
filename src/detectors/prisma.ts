import { lstatSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { parse } from "yaml";
import { withoutComments } from "./env-scan.js";
import { dependencyVersion, type toolchainInput, workspacePackages } from "./stack.js";
import type { PackageJson } from "./toolchain.js";

type Tools = ReturnType<typeof toolchainInput>;
type Package = { dir: string; pkg: PackageJson };
function field(value: unknown, ...keys: string[]): unknown {
  for (const key of keys) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

// Only plain resolved versions may reach output. A dependency spec can be a private URL.
function version(value: unknown) {
  if (typeof value === "string") return /^(\d+\.\d+\.\d+)(?:\(|$)/.exec(value)?.[1];
}
function readLock(root: string, file: string | null) {
  try {
    if (file === "pnpm-lock.yaml")
      return parse(readFileSync(join(root, file), "utf8"), { logLevel: "silent" }) as unknown;
    if (file === "package-lock.json" || file === "npm-shrinkwrap.json")
      return JSON.parse(readFileSync(join(root, file), "utf8")) as unknown;
  } catch {
    /* The lockfile check reports invalid files separately. */
  }
}

function versions(lock: unknown, dir: string, pkg: PackageJson, root: PackageJson, npm: boolean) {
  function resolve(name: string, member: string, owner: PackageJson) {
    const request = dependencyVersion(owner, name);
    if (!request) return;
    if (npm)
      return (
        version(field(lock, "packages", `node_modules/${name}`, "version")) ?? version(request)
      );
    const importer = field(lock, "importers", member) ?? (member === "." ? lock : undefined);
    const entry = field(importer, "dependencies", name) ?? field(importer, "devDependencies", name);
    return version(field(entry, "version") ?? entry) ?? version(request);
  }
  const client = resolve("@prisma/client", dir, pkg);
  const cli =
    resolve("prisma", dir, pkg) ?? (dir !== "." ? resolve("prisma", ".", root) : undefined);
  const engine = npm
    ? (version(
        field(lock, "packages", "node_modules/prisma/node_modules/@prisma/engines", "version"),
      ) ?? version(field(lock, "packages", "node_modules/@prisma/engines", "version")))
    : (version(field(lock, "snapshots", `prisma@${cli}`, "dependencies", "@prisma/engines")) ??
      version(field(lock, "packages", `/prisma@${cli}`, "dependencies", "@prisma/engines")));
  return {
    client: client ?? null,
    cli: cli ?? null,
    engine: engine ?? resolve("@prisma/engines", dir, pkg) ?? null,
  };
}

const targets = new Set([
  "native",
  "linux-musl",
  "linux-musl-openssl-3.0.x",
  "linux-musl-arm64-openssl-3.0.x",
  "linux-musl-arm64-openssl-1.1.x",
  "debian-openssl-1.1.x",
  "debian-openssl-3.0.x",
  "linux-arm64-openssl-3.0.x",
  "linux-arm64-openssl-1.1.x",
  "darwin",
  "darwin-arm64",
  "windows",
]);
function binaryTargets(block: string) {
  const match = /\bbinaryTargets\s*=\s*(\[[^\]]*\])?/.exec(block);
  if (!match) return ["native"];
  if (!match[1] || !/^\[\s*(?:"[\w.-]+"\s*,\s*)*"[\w.-]+"\s*,?\s*\]$/.test(match[1]))
    return ["unknown"];
  return [...match[1].matchAll(/"([^"]+)"/g)].map(([, name]) =>
    name && targets.has(name) ? name : "unknown",
  );
}

function generators(path: string) {
  const block = /\bgenerator\s+\w+\s*\{([^{}]*)\}/g;
  const result = [];
  for (const [, body] of withoutComments(readFileSync(path, "utf8")).matchAll(block)) {
    if (!body) continue;
    const provider = /\bprovider\s*=\s*"(prisma-client(?:-js)?)"/.exec(body)?.[1];
    if (!provider) continue;
    const type = /\bengineType\s*=\s*"(client|library|binary)"/.exec(body)?.[1];
    result.push({
      provider,
      engineType: type ?? (/\bengineType\s*=/.test(body) ? "unknown" : "default"),
      binaryTargets: binaryTargets(body),
    });
  }
  return result;
}

/** Inspect the selected app and the workspace dependencies built with it. */
export function prismaPackages(cwd: string, tools: Tools, file: string | null) {
  const packages: Package[] = [
    { dir: relative(tools.dir, cwd).split(sep).join("/") || ".", pkg: tools.app ?? {} },
    ...workspacePackages(cwd, tools).filter((p) => p.build),
  ];
  let lock: unknown;
  type Evidence = ReturnType<typeof versions> & {
    packageFile: string;
    lockfile: string | null;
    schema: string | null;
    generator: ReturnType<typeof generators>[number] | null;
  };
  return packages.flatMap<Evidence>(({ dir, pkg }) => {
    const folder = join(tools.dir, dir);
    const prefix = dir === "." ? "" : `${dir}/`;
    const schemas = ["prisma/schema.prisma", "schema.prisma"].filter((path) =>
      lstatSync(join(folder, path), { throwIfNoEntry: false })?.isFile(),
    );
    if (
      !schemas.length &&
      !dependencyVersion(pkg, "prisma") &&
      !dependencyVersion(pkg, "@prisma/client")
    )
      return [];
    lock ??= readLock(tools.dir, file);
    const pins = versions(
      lock,
      dir,
      pkg,
      tools.pkg,
      file === "package-lock.json" || file === "npm-shrinkwrap.json",
    );
    const configs = schemas.flatMap((schema) =>
      generators(join(folder, schema)).map((generator) => ({ schema: prefix + schema, generator })),
    );
    const evidence = { packageFile: `${prefix}package.json`, lockfile: file, ...pins };
    return configs.length
      ? configs.map((c) => ({ ...evidence, ...c }))
      : [{ ...evidence, schema: schemas[0] ? prefix + schemas[0] : null, generator: null }];
  });
}
