import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import * as z from "zod";
import { matchesStatus, probeSettings } from "../commands/probe.js";
import { workspaceRoot } from "../detectors/workspace.js";
import type { ManifestV1 } from "../manifest/schema.js";
import { verifyPlanFiles } from "./plan.js";

// A local freshness hint, not a content signature. Never read or hash input
// values. Include the member, sibling packages, lockfile and generated plan.
export function contextStamp(context: string, member: string): string | null {
  const hash = createHash("sha256").update(JSON.stringify([context, member]));
  let remaining = 50000;
  function visit(dir: string) {
    for (const entry of readdirSync(dir).sort()) {
      if (
        ["node_modules", ".next", ".turbo"].includes(entry) ||
        (dir === context && entry === ".git")
      )
        continue;
      if (--remaining < 0) throw Error();
      const path = join(dir, entry);
      const file = lstatSync(path, { bigint: true });
      if (file.isDirectory()) visit(path);
      else
        hash.update(
          JSON.stringify([
            path,
            String(file.size),
            String(file.ctimeNs),
            String(file.mtimeNs),
            String(file.mode),
          ]),
        );
    }
  }
  try {
    visit(context);
    return hash.digest("hex");
  } catch {
    // A large or unreadable tree must not change the build's outcome.
    return null;
  }
}

const resultSchema = z.object({
  schemaVersion: z.literal(1),
  command: z.literal("build"),
  status: z.enum(["success", "error"]),
  errors: z.array(z.object({ code: z.string() })),
  data: z.object({
    contextStamp: z.string().regex(/^[a-f0-9]{64}$/),
    stage: z.enum(["docker", "build", "database", "migration", "startup", "probe"]),
    smoke: z.boolean(),
    image: z.object({ id: z.string().regex(/^sha256:[a-f0-9]{64}$/) }).nullable(),
    cleanupFailures: z.array(z.string()),
    probe: z
      .object({
        path: z.string(),
        expectedStatuses: z.union([
          z.literal("2xx/3xx"),
          z.array(z.number().int().min(200).max(599)).min(1),
        ]),
        status: z.number().int().min(200).max(599),
      })
      .nullable(),
  }),
});

function readResult(path: string) {
  if (!lstatSync(path).isFile()) throw Error();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 65536) throw Error();
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes) !== stat.size) throw Error();
    return resultSchema.parse(JSON.parse(bytes.toString("utf8")));
  } finally {
    closeSync(fd);
  }
}

export type Evidence = {
  plan: "pass" | "unknown" | "stale";
  build: "pass" | "unknown" | "stale" | "blocker";
  health: "pass" | "unknown" | "stale" | "blocker";
  failure?: "migration" | "database" | "startup" | "probe" | "cleanup" | "invalid" | "incomplete";
};

export function localEvidence(
  cwd: string,
  manifest: ManifestV1 | undefined,
  file?: string,
): Evidence {
  const evidence: Evidence = { plan: "unknown", build: "unknown", health: "unknown" };
  if (!manifest) return evidence;
  try {
    if (!lstatSync(join(cwd, ".epsylon"), { throwIfNoEntry: false })) return evidence;
    verifyPlanFiles(cwd, manifest);
    evidence.plan = "pass";
  } catch {
    evidence.plan = "stale";
    if (file !== undefined) evidence.build = evidence.health = "stale";
    return evidence;
  }
  if (file === undefined) return evidence;
  try {
    const { data, status, errors } = readResult(file);
    if (data.contextStamp !== contextStamp(workspaceRoot(realpathSync(cwd)), manifest.project.root))
      return { ...evidence, build: "stale", health: "stale" };
    if (status === "error") {
      if (data.cleanupFailures.length) return { ...evidence, failure: "cleanup" };
      if (errors.some((error) => ["CANCELLED", "TIMEOUT"].includes(error.code)))
        return { ...evidence, failure: "incomplete" };
      if (data.stage === "build") return { ...evidence, build: "blocker" };
      if (data.smoke && data.image && data.stage !== "docker")
        return { ...evidence, build: "pass", health: "blocker", failure: data.stage };
      return { ...evidence, failure: "incomplete" };
    }
    if (!data.image || errors.length || data.cleanupFailures.length) throw Error();
    if (!data.smoke && data.stage === "build" && data.probe === null)
      return { ...evidence, build: "pass" };
    const probe = data.probe;
    if (
      !data.smoke ||
      data.stage !== "probe" ||
      !probe ||
      typeof probeSettings(probe.path) === "string" ||
      !matchesStatus(probe, probe.status)
    )
      throw Error();
    return { ...evidence, build: "pass", health: "pass" };
  } catch {
    return { ...evidence, failure: "invalid" };
  }
}
