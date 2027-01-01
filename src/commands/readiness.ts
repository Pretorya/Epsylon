import type { Evidence } from "../local/evidence.js";

export type DoctorCheck = {
  id: string;
  status: "pass" | "error" | "warning" | "skipped";
  operation: string;
  message: string;
};

const categories = {
  configuration: "Configuration",
  dependencies: "Dependencies",
  environment: "Environment",
  migrations: "Migrations",
  "image-build": "Image build",
  "application-health": "Application health",
};
type Category = keyof typeof categories;
const severity = ["blocker", "stale", "unknown", "warning", "pass"] as const;
type State = (typeof severity)[number];
type Finding = {
  id: string;
  status: State;
  message?: string;
  action?: string;
  checkIndex?: number;
};

function category(id: string): Category {
  switch (id) {
    case "node":
    case "engines":
    case "package-manager":
    case "lockfile":
    case "lockfile-metadata":
    case "prisma-engine":
      return "dependencies";
    case "build-inputs":
    case "environment-input":
      return "environment";
    case "migrations":
      return "migrations";
    case "docker":
    case "compose":
    case "build-log":
    case "build-script":
    case "vercel":
    case "database-access":
      return "image-build";
    default:
      return "configuration";
  }
}

function fromCheck(check: DoctorCheck, checkIndex: number): Finding {
  const { id, message } = check;
  const status =
    check.status === "error" ? "blocker" : check.status === "skipped" ? "unknown" : check.status;
  const finding: Finding = { id, status, checkIndex };
  if (status !== "pass") {
    // Most diagnostics already give specific, sanitized manual instructions.
    finding.action = message;
    if (id === "lockfile" || id === "lockfile-metadata")
      finding.action =
        "Review the root lockfile and the install instructions from epsylon fix before changing dependencies.";
    if (id === "environment-input")
      finding.action =
        "Review the variable's use and delivery in environment.variables, then rerun epsylon doctor.";
    if (id === "migrations" && status === "blocker")
      finding.action =
        "Review epsylon fix --migrations and the planned job before editing scripts.";
    if (id === "next-config" && status === "warning")
      finding.action = "Run epsylon fix to review the proposed settings or manual steps.";
  }
  return finding;
}

const verify =
  "Run epsylon build --smoke --json and pass the saved output to epsylon doctor --build-result <file>.";
const failureActions = {
  database:
    "Check the disposable PostgreSQL image and isolated network, then rerun the smoke test.",
  migration:
    "Review database.migrations and the SQL history against an empty database. Rerun epsylon build --smoke.",
  startup: "Check runtime inputs and the standalone server, then rerun epsylon build --smoke.",
  probe: "Check the route and --expect-status, then rerun epsylon build --smoke.",
  cleanup:
    "Inspect cleanupFailures in the original result. Remove only the listed test resources before retrying.",
  incomplete: "Check Docker and the timeout, then repeat the interrupted check.",
  invalid:
    "Supply an unmodified local epsylon build --json result stored outside the build context.",
};

export function readiness(checks: DoctorCheck[], evidence: Evidence, hasManifest: boolean) {
  const groups = (Object.keys(categories) as Category[]).map((id) => {
    const findings: Finding[] = [];
    for (const [index, check] of checks.entries())
      if (category(check.id) === id) findings.push(fromCheck(check, index));

    if (id === "configuration") {
      const { plan } = evidence;
      findings.push(
        plan === "pass"
          ? { id: "plan", status: plan, message: "Generated Docker files match the manifest." }
          : {
              id: "plan",
              status: plan,
              message:
                plan === "stale"
                  ? "Generated Docker files are stale or unsafe."
                  : "No verified Docker plan.",
              action: hasManifest
                ? "Review epsylon.yaml and run epsylon plan."
                : "Run epsylon init in the app directory, review epsylon.yaml and run epsylon plan.",
            },
      );
    }
    const { build, health, failure } = evidence;
    if (id === "image-build") {
      const message =
        build === "pass"
          ? "Local image built."
          : build === "stale"
            ? "The build result does not match this checkout."
            : build === "blocker"
              ? "Local image build failed."
              : "No verified local build.";
      findings.push({
        id: "build",
        status: build,
        message,
        ...(build === "pass"
          ? {}
          : {
              action:
                build === "blocker"
                  ? "Review the failed build step and inputs. Rerun epsylon build."
                  : verify,
            }),
      });
      if (failure === "cleanup" || failure === "invalid" || failure === "incomplete")
        findings.push({
          id: "build-result",
          status: failure === "cleanup" ? "blocker" : "warning",
          message: "The supplied run is incomplete or unverifiable.",
          action: failureActions[failure],
        });
    }
    if (id === "migrations" && failure === "migration")
      findings.push({
        id: "migration-job",
        status: "blocker",
        message: "The local migration failed before startup.",
        action: failureActions.migration,
      });
    if (id === "application-health") {
      const status = failure === "migration" || failure === "database" ? "unknown" : health;
      if (failure === "database")
        findings.push({
          id: "database",
          status: "blocker",
          message: "Disposable database setup failed.",
          action: failureActions.database,
        });
      const message =
        status === "pass"
          ? "The local smoke probe matched its expected status."
          : status === "stale"
            ? "The old probe no longer applies."
            : failure === "startup"
              ? "The application failed to start."
              : failure === "probe"
                ? "The local HTTP probe failed."
                : "No verified HTTP probe.";
      findings.push({
        id: "probe",
        status,
        message,
        ...(status === "pass"
          ? {}
          : {
              action:
                failure === "startup" || failure === "probe" ? failureActions[failure] : verify,
            }),
      });
    }
    const status =
      severity.find((state) => findings.some((item) => item.status === state)) ?? "unknown";
    return { id, status, findings };
  });
  const all = groups.flatMap((g) => g.findings);
  const blocker = all.find((f) => f.status === "blocker");
  const incomplete = all.find((f) => f.status !== "pass");
  const next =
    blocker ??
    all.find((f) => f.id === "next-config" && f.status === "warning") ??
    all.find((f) => f.id === "plan" && f.status !== "pass") ??
    all.find((f) => f.id === "build-result") ??
    incomplete;
  return {
    status: blocker ? "blocked" : incomplete ? "partial" : "ready",
    nextAction:
      next?.action ?? "Review the target and run epsylon deploy --dry-run before deploying.",
    groups,
  };
}

export function describeReadiness(report: ReturnType<typeof readiness>, checks: DoctorCheck[]) {
  const shown = new Set([report.nextAction]);
  const lines = [
    `Deployment readiness (local) — ${report.status}`,
    `Next step — ${report.nextAction}`,
  ];
  for (const group of report.groups) {
    lines.push(`\n${categories[group.id]} [${group.status}]`);
    for (const finding of group.findings) {
      const check = finding.checkIndex === undefined ? undefined : checks[finding.checkIndex];
      lines.push(
        check
          ? `[${check.status}] ${check.id} (${check.operation}): ${check.message}`
          : `[${finding.status}] ${finding.message}`,
      );
      if (
        finding.action &&
        finding.action !== (check?.message ?? finding.message) &&
        !shown.has(finding.action)
      ) {
        shown.add(finding.action);
        lines.push(`  ${finding.action}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}
