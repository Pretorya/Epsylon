import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { artifactDiagnostics, readArtifactLog } from "../src/detectors/artifact-log.js";
import { buildProgram } from "../src/program.js";

const temp: string[] = [];
function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "epsylon-artifacts-"));
  temp.push(cwd);
  writeFileSync(
    join(cwd, "package.json"),
    JSON.stringify({
      name: "fixture",
      dependencies: { next: "15.1.5" },
      scripts: { build: "next build" },
    }),
  );
  writeFileSync(
    join(cwd, "package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { next: "15.1.5" } },
        "node_modules/next": { version: "15.1.5" },
      },
    }),
  );
  return cwd;
}
afterEach(() => {
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
  process.exitCode = undefined;
});

function doctor(cwd: string, log: string, json = true) {
  let out = "",
    err = "";
  buildProgram({
    writeOut: (t) => {
      out += t;
    },
    writeErr: (t) => {
      err += t;
    },
  }).parse(["doctor", "--cwd", cwd, "--build-log", log, ...(json ? ["--json"] : [])], {
    from: "user",
  });
  expect(err).toBe("");
  expect(out).not.toContain("private-value");
  if (json) expect(out.trim().split("\n")).toHaveLength(1);
  return json ? JSON.parse(out) : out;
}

const swc = [
  "#15 [builder 4/4] RUN npm run build",
  "#15 0.931 Found lockfile missing swc dependencies, patching...",
  "#15 1.063 Downloading swc package @next/swc-linux-x64-gnu... to /private-value",
];
it("replays the Prisma demo SWC failure and a successful download without disclosing logs", () => {
  const cwd = fixture();
  const log = join(cwd, "private-value.log");
  writeFileSync(
    log,
    [
      ...swc,
      "#15 1.25 HTTPS_PROXY=https://user:private-value@proxy.invalid",
      "#15 6.068 [TypeError: fetch failed]",
      "#15 6.068 [cause]: [Error: getaddrinfo EAI_AGAIN registry.npmjs.org]",
      "#15 ERROR: process failed",
    ].join("\n"),
  );
  expect(doctor(cwd, log)).toMatchObject({
    status: "success",
    data: {
      artifactDiagnostics: [
        {
          artifact: "swc",
          stage: "build",
          cause: "network",
          action: expect.stringContaining("proxy"),
        },
      ],
    },
  });
  expect(doctor(cwd, log, false)).toContain("build-log (build)");
  writeFileSync(
    log,
    [
      ...swc,
      "#15 Downloading swc package @next/swc-linux-x64-musl",
      "#15 Compiled successfully",
      "#15 DONE 45s",
    ].join("\n"),
  );
  expect(doctor(cwd, log).data.artifactDiagnostics).toEqual([]);
});

it.each([
  ["npm ci\nCannot find module '@next/swc-linux-arm64-musl'", "install", "swc", "package"],
  ["next build\nFailed to load SWC binary for linux/x64", "build", "swc", "unknown"],
  [
    "#2 [deps 2/2] RUN npm ci\n#2 npm ERR! code EBADPLATFORM @next/swc-darwin-arm64",
    "install",
    "swc",
    "platform",
  ],
  ["@next/swc-linux-x64-gnu: wrong ELF class", "unknown", "swc", "platform"],
  [
    "prisma generate\nError: Failed to fetch sha256 checksum at https://binaries.prisma.sh/all_commits/private-value - 403 Forbidden",
    "generate",
    "prisma-engine",
    "network",
  ],
  [
    "npm ci\nrequest to https://binaries.prisma.sh/private-value failed, reason: getaddrinfo ENOTFOUND",
    "install",
    "prisma-engine",
    "network",
  ],
  [
    "prisma generate\nFailed to download schema-engine 404 Not Found",
    "generate",
    "prisma-engine",
    "package",
  ],
  ["prisma generate\nQuery engine checksum mismatch", "generate", "prisma-engine", "unknown"],
  [
    "PrismaClientInitializationError: Prisma Client could not locate the Query Engine for runtime linux-musl",
    "runtime",
    "prisma-engine",
    "platform",
  ],
  [
    "npm run build\nPrismaClientInitializationError: Unable to require libquery_engine-linux-musl.so.node\nError loading shared library libssl.so.1.1: No such file or directory",
    "build",
    "prisma-engine",
    "native-library",
  ],
])("reports fixed guidance for %s", (source, stage, artifact, cause) => {
  const result = artifactDiagnostics(source);
  expect(result).toMatchObject([{ stage, artifact, cause }]);
  expect(JSON.stringify(result)).not.toContain("private-value");
  if (cause === "native-library") expect(result[0]?.action).toContain("OpenSSL");
});

it("separates parallel steps, ignores successful engines and unrelated connectivity errors", () => {
  expect(
    artifactDiagnostics(
      [
        "#1 [deps 1/2] RUN npm ci",
        "#1 Downloading Prisma engines",
        "#2 EAI_AGAIN unrelated service",
        "#1 DONE 9s",
        "#1 ECONNRESET",
        "Authorization: Bearer ENOTFOUND",
        "Failed to fetch https://example.invalid/?password=swc",
      ].join("\n"),
    ),
  ).toEqual([]);
  expect(
    artifactDiagnostics(
      "prisma generate\nDownloading Prisma engines\nDownloaded query engine\nETIMEDOUT",
    ),
  ).toEqual([]);
});

it("bounds the report and keeps ambiguous failures independent from unrelated downloads", () => {
  const entries = ["npm ci", "prisma generate", "next build", "node server.js"].flatMap(
    (stage, i) =>
      [
        "failed to load SWC",
        "SWC binary wrong ELF class",
        "Downloading SWC package EAI_AGAIN",
        "Cannot find module @next/swc-linux-x64-musl",
      ].map((error, j) => `#${i * 4 + j} ${stage} ${error}`),
  );
  expect(artifactDiagnostics(entries.join("\n"))).toHaveLength(12);
  expect(
    artifactDiagnostics(
      "#10 RUN prisma generate\n#10 Download query engine ENETUNREACH\nRUN prisma generate\nDownload query engine ENETUNREACH",
    ),
  ).toMatchObject([{ stage: "generate", cause: "network", artifact: "prisma-engine" }]);
  expect(artifactDiagnostics("Prisma engine and SWC binary failed to load")).toEqual([]);
  expect(
    artifactDiagnostics("prisma generate\nDownload schema-engine\nnext build\nEAI_AGAIN"),
  ).toEqual([]);
});

it("reads only the tail, rejects links and hides inaccessible paths", () => {
  const cwd = fixture(),
    log = join(cwd, "private-value.log");
  expect(doctor(cwd, log)).toMatchObject({
    status: "error",
    errors: [{ code: "DOCTOR_BUILD_LOG" }],
  });
  writeFileSync(
    log,
    `Failed to load SWC binary\n${"x".repeat(140000)}\nprisma generate\nDownloading query engine\nETIMEDOUT`,
  );
  expect(readArtifactLog(log)).toMatchObject([{ cause: "network", artifact: "prisma-engine" }]);
  const link = join(cwd, "link");
  symlinkSync(log, link);
  expect(() => readArtifactLog(link)).toThrow();
  expect(() => readArtifactLog(cwd)).toThrow();
});
