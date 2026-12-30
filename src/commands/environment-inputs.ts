import type { SourceReview } from "../detectors/source-review.js";
import { kvUrlNames } from "../generators/docker.js";
import { isPlatformVariable, isPostgresUrl } from "../manifest/environment.js";
import { HOST_CREDENTIAL_VARIABLES } from "../manifest/host.js";
import type { ManifestV1 } from "../manifest/schema.js";
import { connectionVariableNames } from "../targets/postgres.js";

/** Describe source requirements independently of the operator's deployment settings. */
export function environmentInputs(review: SourceReview, manifest: ManifestV1) {
  const variables = new Map(manifest.environment.variables.map((v) => [v.name, v]));
  const managed = new Set(kvUrlNames(manifest));
  if (manifest.database.postgres.detected)
    for (const n of connectionVariableNames(manifest)) managed.add(n);
  const names = new Set([...review.inputs.keys(), ...variables.keys()]);
  return [...names].sort().flatMap((name) => {
    if (
      name.startsWith("EPSYLON_") ||
      isPlatformVariable(name) ||
      HOST_CREDENTIAL_VARIABLES.includes(name)
    )
      return [];
    const variable = variables.get(name);
    const evidence = review.inputs.get(name) ?? [];
    const build = evidence.some((e) => e.phase === "build" || e.phase === "shared");
    const runtime = evidence.some((e) => e.phase === "runtime" || e.phase === "shared");
    const phase =
      build && runtime ? "shared" : build ? "build-only" : runtime ? "runtime-only" : "unknown";
    const requirements = new Set(evidence.map((e) => e.requirement));
    const requirement =
      (["required", "conditional", "optional"] as const).find((r) => requirements.has(r)) ??
      "unknown";
    const shapes = [...new Set(evidence.flatMap((e) => (e.shape ? [e.shape] : [])))];
    const exposed = name.startsWith("NEXT_PUBLIC_");
    const delivery = exposed
      ? variable?.secret
        ? "blocked"
        : "public-build-argument"
      : variable?.build
        ? "build-secret"
        : managed.has(name)
          ? "managed-runtime"
          : "private-runtime";
    const advice: string[] = [];
    if (!variable && !managed.has(name))
      advice.push("Missing from environment.variables. Review before declaring it.");
    if (delivery === "blocked")
      advice.push("Private value under a public prefix. Rename it before use.");
    else if (exposed)
      advice.push(
        "Use a public build argument only for browser-safe data. Rebuild after changing it.",
      );
    else if (managed.has(name) || isPostgresUrl(name)) {
      advice.push(
        managed.has(name)
          ? "Use the managed connection at runtime."
          : "Review the runtime connection.",
      );
      if (build || variable?.build)
        advice.push("Defer live reads. Never provide production database access to a build.");
    } else if (variable?.build) {
      advice.push(
        "Supply the approved BuildKit secret on every deploy. It remains available at runtime.",
      );
      if (!build) advice.push("Review whether the build still needs it.");
    } else if (build)
      advice.push(
        "Check whether the build needs this value. Only after review, use build: true for a private build secret.",
      );
    else if (runtime)
      advice.push(
        "Supply privately at runtime with deploy --env-file. Keep it out of build arguments.",
      );
    else advice.push("Trace the consumer before granting build access.");
    if (variable && !variable.required && requirement === "required")
      advice.push("Source validation requires this input. Review the optional manifest setting.");
    if (variable?.required && requirement === "optional")
      advice.push("The manifest requires this input despite a source fallback or optional schema.");
    if (shapes.length) advice.push(`Expected format is ${shapes.join(", ")}.`);
    return [
      {
        name,
        phase,
        requirement,
        delivery,
        settings: variable
          ? { required: variable.required, secret: variable.secret, build: variable.build ?? false }
          : null,
        evidence,
        action: advice.join(" "),
      },
    ];
  });
}
