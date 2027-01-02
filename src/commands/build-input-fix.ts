import { join, relative, sep } from "node:path";
import { listSourceFiles, scanEnv } from "../detectors/env-scan.js";
import { SourceReview } from "../detectors/source-review.js";
import { toolchainInput, workspacePackages } from "../detectors/stack.js";
import { reviewedUmamiInputs, umamiBuildAdvice } from "../detectors/umami-inputs.js";
import { MANIFEST_FILENAME as file, parseManifestYaml } from "../manifest/document.js";
import { isMachineVariable, isPostgresUrl } from "../manifest/environment.js";
import { environmentInputs } from "./environment-inputs.js";
import { manifestInsertion } from "./manifest-insertion.js";

export function proposeBuildInput(
  cwd: string,
  root: string,
  name: string | undefined,
  inputs: string[],
  read: (path: string) => string | undefined,
) {
  const source = read(join(cwd, file));
  if (!source)
    return {
      kind: "manual" as const,
      file,
      reason: "Run epsylon init in the selected application before reviewing build inputs.",
    };
  const manifest = parseManifestYaml(source);
  if (manifest.project.root !== (relative(root, cwd).split(sep).join("/") || ".")) throw Error();
  const review = new SourceReview();
  function inspect(dir: string, prefix = "") {
    // Bind approvals to all scanned sources, including changes that leave line numbers intact.
    for (const f of [".env.example", ".env.local.example", "schema.prisma", "prisma/schema.prisma"])
      read(join(dir, f));
    for (const path of listSourceFiles(dir).sort()) read(path);
    scanEnv(dir, review, prefix);
  }
  inspect(cwd);
  if (root !== cwd) read(join(root, "package.json"));
  for (const dep of workspacePackages(cwd, toolchainInput(cwd))) {
    if (!dep.build) continue;
    const dir = join(root, dep.dir);
    read(join(dir, "package.json"));
    inspect(dir, `${dep.dir}/`);
  }
  const vars = manifest.environment.variables;
  const umami =
    cwd === root && manifest.database.postgres.detected && reviewedUmamiInputs(cwd, read);
  const rows = environmentInputs(review, manifest)
    .filter((row) => !name || row.name === name)
    .map((row) => {
      const entries = vars.filter((v) => v.name === row.name);
      const required = row.evidence.some(
        (e) => e.requirement === "required" && (e.phase === "shared" || e.phase === "build"),
      );
      const bypass = row.name === "SKIP_DB_CHECK" || row.name === "SKIP_DB_MIGRATION";
      const advice = umami ? umamiBuildAdvice(row.name, row.evidence) : undefined;
      const eligible =
        !bypass &&
        (required || (advice !== undefined && entries[0]?.secret !== false)) &&
        entries.length <= 1 &&
        /^[A-Za-z_]\w*$/.test(row.name) &&
        entries[0]?.build === undefined &&
        !row.name.startsWith("NEXT_PUBLIC_") &&
        !isMachineVariable(row.name) &&
        !/^(?:DOCKER_|BUILDX_|BUILDKIT_|LD_|DYLD_|NODE_OPTIONS$|XDG_RUNTIME_DIR$|SYSTEMROOT$)/i.test(
          row.name,
        );
      const proposedDelivery = eligible ? "build-secret" : row.delivery;
      const decision = eligible
        ? "approval-required"
        : entries[0]?.build === false
          ? "opted-out"
          : entries.length !== 1 || row.delivery === "blocked" || row.phase === "unknown"
            ? "manual"
            : row.settings?.build ||
                row.delivery === "public-build-argument" ||
                row.phase === "runtime-only"
              ? "keep"
              : "manual";
      const action = bypass
        ? "Keep database checks and migrations enabled. Review the migration job separately."
        : row.action;
      return { ...row, action, proposedDelivery, decision, ...(advice ? { review: advice } : {}) };
    });
  const result = { file, environmentInputs: rows };
  const row = rows[0];
  if (!name || !row || row.decision !== "approval-required") {
    const reason = !name
      ? "Review each input and its source. No build access has been granted."
      : !row
        ? "No eligible application input found. Review the variable name and epsylon.yaml."
        : row.decision === "opted-out"
          ? "Explicit build: false preserved. Review the opt-out manually."
          : row.decision === "keep"
            ? "Keep the existing delivery and runtime settings."
            : "Check the declaration, name and evidence manually. No build access granted.";
    return {
      ...result,
      kind: row?.decision === "keep" && name ? ("unchanged" as const) : ("manual" as const),
      reason,
    };
  }
  const index = vars.findIndex((v) => v.name === name);
  const variable = vars[index];
  const path: (string | number)[] = ["environment", "variables"];
  let setting = "build: true";
  let reason = `Require ${name} as a private BuildKit secret during the build. Review the build code before granting access.`;
  if (row.review) reason += ` ${row.review}`;
  if (variable) {
    variable.build = true;
    path.push(index);
    reason += ` Keep runtime settings. ${row.action}`;
  } else {
    vars.unshift({ name, required: false, secret: true, build: true });
    setting = `- {name: "${name}", required: false, secret: true, build: true}`;
    if (isPostgresUrl(name)) reason += " Never provide production database access to a build.";
    reason +=
      " Add this private input to environment.variables. Supply it on every deployment. It will also be available at runtime.";
  }
  return {
    ...manifestInsertion(cwd, inputs, source, manifest, path, setting, reason),
    environmentInputs: rows,
  };
}
