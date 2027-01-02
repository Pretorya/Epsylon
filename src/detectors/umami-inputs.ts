import { createHash } from "node:crypto";
import { join } from "node:path";
import type { InputEvidence } from "./input-evidence.js";
import { packageScripts } from "./package-scripts.js";

// Reviewed at umami-software/umami@71b7be542490. Require the complete scripts,
// including their early exits. Do not infer an exception from a variable name.
const build =
  "npm-run-all check:env build:db check:db build:tracker build:recorder build:geo build:openapi build:packages build:app";

export function reviewedUmamiInputs(cwd: string, read: (path: string) => string | undefined) {
  const scripts = packageScripts(cwd);
  const command = scripts.get("build");
  if (
    (command !== build && command !== build.replace(" check:db", "")) ||
    scripts.get("check:env") !== "node scripts/check-env.js" ||
    scripts.get("check:db") !== "node scripts/check-db.js" ||
    scripts.get("build:geo") !== "node scripts/build-geo.js"
  )
    return false;
  function digest(file: string) {
    const source = read(join(cwd, "scripts", file));
    return source && createHash("sha256").update(source.replaceAll("\r\n", "\n")).digest("hex");
  }
  return (
    digest("check-env.js") === "fe1d8ab8a355cff0a3c60616b22d51215f3c09aa63697fa7f0e680f33375aeb8" &&
    digest("build-geo.js") === "dde4ae921e85504e39b2a523170348c353bb46df2801d2b04620433b565f07d7"
  );
}

export function umamiBuildAdvice(name: string, evidence: InputEvidence[]) {
  if (
    name === "DATABASE_URL" &&
    evidence.some(
      (e) =>
        e.phase === "build" &&
        e.source.startsWith("scripts/check-env.js:") &&
        e.reason === "build validation" &&
        e.requirement === "conditional",
    )
  )
    return "Umami checks presence during environment validation by default. Use a synthetic URL in an isolated build only. This grants no network access. Review the migration job separately and remove build access before deployment.";
  if (
    name === "SKIP_BUILD_GEO" &&
    evidence.length === 1 &&
    evidence[0]?.phase === "build" &&
    evidence[0].source.startsWith("scripts/build-geo.js:") &&
    evidence[0].requirement === "optional"
  )
    return "Optional Umami setting. Any nonempty value skips the GeoLite downloads, including City and ASN. Database checks and migrations remain separate.";
}
