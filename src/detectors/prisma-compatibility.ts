import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { prismaPackages } from "./prisma.js";

type Package = ReturnType<typeof prismaPackages>[number];

// Only echo recognised public Node tags. Private registry references and ARG
// expressions can contain credentials. Follow named stages in Epsylon plans.
export function prismaImages(cwd: string, planned: string) {
  const file = ".epsylon/Dockerfile";
  const path = join(cwd, file);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile())
    return { source: "generated plan", planned, build: planned, runtime: planned };
  const stages = new Map<string, string>();
  let last = "unknown";
  let count = 0;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (!/^\s*FROM\s/i.test(line)) continue;
    count++;
    const [, base, alias] = /^\s*FROM\s+(\S+)(?:\s+AS\s+([\w.-]+))?\s*$/i.exec(line) ?? [];
    last =
      base &&
      /^node:\d+(?:\.\d+){0,2}-(?:alpine(?:\d+\.\d+)?|(?:bookworm|bullseye|trixie)(?:-slim)?)$/.test(
        base,
      )
        ? base
        : (stages.get(base?.toLowerCase() ?? "") ?? "unknown");
    if (alias) stages.set(alias.toLowerCase(), last);
  }
  return {
    source: file,
    planned,
    build: stages.get("builder") ?? (count === 1 ? last : "unknown"),
    runtime: stages.get("runner") ?? last,
  };
}
type Images = ReturnType<typeof prismaImages>;

function family(image: string) {
  if (image === "unknown") return "unknown";
  if (image.includes("-alpine")) return "musl";
  return "glibc";
}

// Minimum Prisma CLI versions in the Prisma schema reference's Alpine table.
// These apply to explicitly requested targets, even alongside "native".
const alpineTargets = [
  ["linux-musl-openssl-3.0.x", 8],
  ["linux-musl-arm64-openssl-1.1.x", 10],
  ["linux-musl-arm64-openssl-3.0.x", 10],
] as const;

export function assessPrisma(pkg: Package, images: Images) {
  const { client, cli, engine, generator } = pkg;
  const { build, runtime } = images;
  const libs = [family(build), family(runtime)];
  const imageNote =
    build !== images.planned || runtime !== images.planned
      ? ` Regenerating with plan uses ${images.planned} for both stages.`
      : "";
  const settings = generator
    ? `${generator.provider}, engineType ${generator.engineType}, binaryTargets ${generator.binaryTargets.join(", ")}`
    : "generator unknown";
  const evidence = [
    `${pkg.packageFile} (${pkg.lockfile ?? "no lockfile"}), ${pkg.schema ?? "schema unknown"}:`,
    `@prisma/client ${client ?? "unknown"}, prisma ${cli ?? "unknown"}, @prisma/engines ${engine ?? "unknown"}, ${settings}.`,
    `${images.source}: build ${build}, runtime ${runtime}.${imageNote}`,
  ].join(" ");
  const upgrade =
    "Align prisma and @prisma/client on a release supporting the target Node.js and OpenSSL versions, refresh the lockfile and regenerate in the build image.";
  const verify =
    "Check the CPU and libssl in both stages. Use matching Alpine musl/OpenSSL 3 targets or Debian Bookworm glibc/OpenSSL 3 in both stages.";
  function result(status: "warning" | "error" | "pass", reason: string, action: string) {
    return { ...pkg, status, reason, action, message: `${evidence} ${reason} ${action}` };
  }
  if (!generator || generator.engineType === "unknown")
    return result(
      "warning",
      "Cannot determine the client engine.",
      "Review the schema, generator and custom Prisma configuration.",
    );
  const major = Number(client?.split(".")[0]);
  const minor = Number(client?.split(".")[1]);
  const misaligned = new Set([client, cli, engine].filter(Boolean)).size > 1;
  if (
    generator.engineType === "client" ||
    (major >= 7 && generator.engineType === "default" && generator.provider === "prisma-client")
  )
    return result(
      misaligned || !client || major < 6 || (major === 6 && minor < 16) ? "warning" : "pass",
      misaligned ? "Prisma package versions differ." : "No native client query engine expected.",
      "Check support for the JS engine (generally available since 6.16), align the client and CLI, and verify the driver adapter separately.",
    );
  const targets = generator.binaryTargets;
  if (cli) {
    const [cliMajor, cliMinor] = cli.split(".").map(Number);
    for (const [target, minimum] of alpineTargets) {
      if (
        targets.includes(target) &&
        cliMajor !== undefined &&
        cliMinor !== undefined &&
        (cliMajor < 4 || (cliMajor === 4 && cliMinor < minimum))
      )
        return result("error", `${target} requires Prisma CLI 4.${minimum}.0 or later.`, upgrade);
    }
  }
  if (libs.includes("unknown") || targets.includes("unknown"))
    return result("warning", "Image family or binary targets unresolved.", verify);
  if (!targets.includes("native")) {
    for (const [index, lib] of libs.entries()) {
      const image = index === 0 ? build : runtime;
      const matches = targets.filter((t) =>
        lib === "musl" ? t.startsWith("linux-musl") : /^(debian-|linux-arm64-)/.test(t),
      );
      if (!matches.length) return result("error", `No binary target for ${lib}.`, verify);
      const onlyOld = matches.every((t) => !t.endsWith("-openssl-3.0.x"));
      const onlyNew = matches.every((t) => t.endsWith("-openssl-3.0.x"));
      const alpine = /alpine3\.(\d+)$/.exec(image)?.[1];
      const ssl3 = alpine ? Number(alpine) >= 17 : /-(bookworm|trixie)/.test(image);
      const ssl1 = alpine ? Number(alpine) < 17 : image.includes("-bullseye");
      if (onlyOld && ssl3)
        return result("error", "Only OpenSSL 1.1 targets for an OpenSSL 3 image.", verify);
      if (onlyNew && ssl1)
        return result("error", "Only OpenSSL 3 targets for an OpenSSL 1.1 image.", verify);
      if (onlyOld && lib === "musl" && !ssl1)
        return result(
          "warning",
          "Legacy musl target needs libssl.so.1.1, normally absent on current Alpine.",
          verify,
        );
    }
  } else if (libs[0] !== libs[1]) {
    return result("warning", "Native generation and runtime use different C libraries.", verify);
  }
  if (misaligned) return result("warning", "Prisma package versions differ.", upgrade);
  if (targets.includes("native") && libs.includes("musl") && major > 0 && major <= 4)
    return result(
      "warning",
      "Older Prisma on Alpine may fall back to libssl.so.1.1 when OpenSSL detection fails, as observed with Prisma 4.13 in Taxonomy.",
      `${upgrade} ${verify}`,
    );
  if (!client || !cli || !engine)
    return result("warning", "Exact package or engine versions unavailable.", upgrade);
  return result("pass", "No static target conflict found.", verify);
}
