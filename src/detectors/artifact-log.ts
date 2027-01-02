import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";

type Artifact = "swc" | "prisma-engine";
type Stage = "install" | "generate" | "build" | "runtime" | "unknown";

const guidance = {
  network: {
    evidence: "An artifact request failed at the network or proxy.",
    action:
      "Check DNS, TLS trust and the builder's approved HTTPS proxy or verified cache. Keep credentials in build secret mounts. Preserve TLS and checksum checks.",
  },
  package: {
    evidence: "The required package or artifact version was missing.",
    action:
      "Review the lockfile and registry for the pinned version and target. Install optional Next.js platform packages and align Prisma CLI and client versions.",
  },
  platform: {
    evidence: "The binary does not match the target platform.",
    action:
      "Check CPU, OS and musl versus glibc. Install or generate for the target in a matching build image. Retrying the same download cannot fix a platform mismatch.",
  },
  "native-library": {
    evidence: "The native loader reported an incompatible or missing shared library.",
    action:
      "Match build and runtime libraries. Check libssl and the Prisma binary target against the base image. Regenerate for a supported OpenSSL version instead of retrying the download.",
  },
  unknown: {
    evidence: "An artifact failure has no unambiguous cause.",
    action:
      "Inspect the first failing step privately. Compare the package lock, target image and approved registry before changing network settings.",
  },
};
type Cause = keyof typeof guidance;
type Finding = { artifact: Artifact; stage: Stage; cause: Cause };
type Context = { stage: Stage; artifact?: Artifact; remaining: number; download: boolean };

function stageOf(line: string) {
  if (/\bprisma generate\b/i.test(line)) return "generate";
  if (/\bnext build\b|\b(?:npm|pnpm|yarn|bun) (?:run )?build\b|\[builder \d+\//i.test(line))
    return "build";
  if (/\b(?:npm ci|(?:npm|pnpm|yarn|bun) install|postinstall)\b|\[deps \d+\//i.test(line))
    return "install";
  if (/\b(?:node server\.js|next start)\b/i.test(line)) return "runtime";
}

function classify(line: string, download: boolean): Cause | undefined {
  if (
    /(?:libssl|libcrypto|libstdc\+\+|libc)\.so[.\d]*.{0,100}(?:not found|cannot open|no such file)|(?:loading shared library|cannot open).{0,80}(?:libssl|libcrypto|libc)\.so|(?:OPENSSL|GLIBC)_\d[\d.]+.{0,80}not found/i.test(
      line,
    )
  )
    return "native-library";
  if (
    /wrong ELF class|invalid ELF header|exec format error|not a valid Win32 application|unsupported platform|EBADPLATFORM|could not locate the Query Engine for runtime|generated for .{0,100}(?:requires|instead)/i.test(
      line,
    )
  )
    return "platform";
  if (
    (download && /\b404\b/.test(line)) ||
    /\b(?:E404|ETARGET|404 Not Found|no matching version)\b|(?:cannot find (?:module|package)|module not found|was not installed).{0,90}(?:@next\/swc|@prisma\/engines)|@next\/swc.{0,100}was not installed/i.test(
      line,
    )
  )
    return "package";
  if (
    /\b(?:ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|ECONNRESET|ECONNREFUSED|UND_ERR_CONNECT_TIMEOUT|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN)\b|proxy authentication required|certificate verify failed/i.test(
      line,
    ) ||
    (download &&
      /fetch failed|socket hang up|proxy connection ended|socket disconnected|network (?:error|unreachable)|\b(?:403|407|502|503|504)\b/i.test(
        line,
      ))
  )
    return "network";
  if (
    /failed to (?:load|download|fetch)|error (?:loading|downloading)|checksum mismatch|could not (?:load|download)|unable to require|integrity check failed/i.test(
      line,
    )
  )
    return "unknown";
}

/** Correlate only nearby lines within the same BuildKit step. Never emit log captures. */
export function artifactDiagnostics(text: string) {
  const contexts = new Map<string, Context>();
  const findings = new Map<string, Finding>();
  for (const raw of stripVTControlCharacters(text.slice(-limit)).split(/\r?\n/)) {
    const line = raw
      .slice(0, 4096)
      .replace(/(?:Bearer\s+|\b[A-Z_][A-Z_0-9]{0,127}=)[^\s,"']+/gi, " ")
      .replace(/https?:\/\/[^\s"']+/gi, (url) =>
        /^https?:\/\/binaries\.prisma\.sh\//i.test(url)
          ? "prisma-engine download"
          : /\/@next(?:\/|%2f)swc-/i.test(url)
            ? "swc download"
            : " ",
      );
    const id = /^#(\d+)\b/.exec(line)?.[1] ?? "plain";
    const step: Context = contexts.get(id) ?? { stage: "unknown", remaining: 0, download: false };
    contexts.set(id, step);
    const stage =
      stageOf(line) ??
      (step.stage === "unknown" && /PrismaClientInitializationError/.test(line)
        ? "runtime"
        : undefined);
    if (stage && stage !== step.stage) {
      step.stage = stage;
      step.remaining = 0;
    }
    const swc =
      /@next\/swc-|\bswc (?:binary|package|download)|download(?:ing)? swc\b|failed to load swc\b/i.test(
        line,
      );
    const prisma =
      /@prisma\/engines\b|prisma-engine|(?:query|schema)[-_ ]engine|libquery_engine|prisma.{0,50}engine/i.test(
        line,
      );
    if (swc || prisma) {
      if (swc && prisma) {
        step.remaining = 0;
        continue;
      }
      const artifact = swc ? "swc" : "prisma-engine";
      if (step.remaining <= 0 || step.artifact !== artifact) step.download = false;
      step.artifact = artifact;
      step.remaining = 6;
      if (/download|fetch|request to/i.test(line)) step.download = true;
    }
    if (!step.artifact || step.remaining-- <= 0) continue;
    if (
      /download(?:ed| complete)|successfully (?:loaded|installed)|compiled successfully|^#\d+ DONE\b/i.test(
        line,
      )
    ) {
      step.remaining = 0;
      continue;
    }
    const cause = classify(line, step.download);
    if (!cause) continue;
    const key = `${id}:${step.stage}:${step.artifact}`;
    const previous = findings.get(key);
    // Fallback downloads often follow an optional-package miss and precede a generic load error.
    if (
      !previous ||
      previous.cause === "unknown" ||
      (previous.cause === "package" && cause !== "unknown")
    )
      findings.set(key, { artifact: step.artifact, stage: step.stage, cause });
  }
  // BuildKit repeats the failed step in a final summary without the step ID.
  const unique = new Map<string, Finding>();
  for (const finding of findings.values())
    unique.set(`${finding.stage}:${finding.artifact}:${finding.cause}`, finding);
  return [...unique.values()]
    .slice(-12)
    .map((finding) => ({ ...finding, ...guidance[finding.cause] }));
}

const limit = 128 * 1024;

export function readLogTail(path: string) {
  if (!lstatSync(path).isFile()) throw Error();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile()) throw Error();
    const buffer = Buffer.alloc(Math.min(limit, file.size));
    const length = readSync(fd, buffer, 0, buffer.length, file.size - buffer.length);
    return buffer.toString("utf8", 0, length);
  } finally {
    closeSync(fd);
  }
}

export function readArtifactLog(path: string) {
  return artifactDiagnostics(readLogTail(path));
}
