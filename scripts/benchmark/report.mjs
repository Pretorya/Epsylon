import { readFileSync } from "node:fs";
import { join } from "node:path";
import apps from "./apps.json" with { type: "json" };

const commands = {
  drizzle: ["./node_modules/.bin/drizzle-kit", "migrate"],
  prisma: ["./node_modules/.bin/prisma", "migrate", "deploy"],
  workspace: ["pnpm", "--filter", "@rallly/database", "exec", "prisma", "migrate", "deploy"],
};

export function migrationSkipped(log) {
  return /skipping (?:database (?:check|migration)|migrations?)|migrations? (?:was |were )?skipped/i.test(
    log,
  );
}

/** The reviewed command must be present in the generated migration stage.
 * The offline score never treats an HTTP response as evidence of migration. */
export function eligible(app, run) {
  if (!["original", "configured"].includes(run.mode)) return false;
  if (run.mode === "original" && (app.risk || run.adjustments?.length || run.automatic?.length))
    return false;
  return hasImageEvidence(app, run);
}

// Mode-specific source and approval checks belong to the caller.
export function hasImageEvidence(app, run, { reviewedWrapper = false } = {}) {
  if (
    run.init !== 0 ||
    run.plan !== 0 ||
    ![0, 1].includes(run.check) ||
    run.build !== 0 ||
    run.skippedMigration !== false ||
    run.risks.length ||
    app.migration === "blocked"
  )
    return false;
  if (run.conditional)
    return (
      (run.mode === "configured" || (reviewedWrapper && run.mode === "assisted")) &&
      app.repo === "vercel/chatbot" &&
      app.sha === "a8989b522fa3672a2ae52f053105e40993b36ca1" &&
      app.migration === "drizzle" &&
      JSON.stringify(run.migration) ===
        JSON.stringify(["./node_modules/.bin/tsx", "lib/db/migrate.ts"])
    );
  const expected = app.migration ? commands[app.migration] : null;
  return expected !== undefined && JSON.stringify(run.migration) === JSON.stringify(expected);
}

export function report(out, goal = 6) {
  const rows = apps.map((app) => {
    function read(mode) {
      const key = `${app.sha.slice(0, 12)}-${mode}`;
      const result = JSON.parse(readFileSync(join(out, `${key}.json`), "utf8"));
      if (
        result.mode !== mode ||
        (mode === "original" && (result.adjustments.length || result.automatic?.length))
      )
        throw Error(`Unexpected variant for ${app.repo}`);
      if (app.risk && mode === "original") {
        const plan = JSON.parse(readFileSync(join(out, `${key}.plan.json`), "utf8"));
        if (
          result.plan !== 1 ||
          result.build !== null ||
          !plan.data?.migrationRisks?.some((r) => r.kind === app.risk)
        )
          throw Error(`Missing migration guard for ${app.repo}`);
      }
      return { ...result, counted: eligible(app, result) };
    }
    return { ...app, original: read("original"), configured: read("configured") };
  });
  const configured = rows.filter((row) => row.configured.counted).length;
  return {
    schemaVersion: 1,
    total: rows.length,
    baseline: rows.filter((row) => row.built06).length,
    original: rows.filter((row) => row.original.counted).length,
    configured,
    goal,
    goalMet: configured >= goal,
    rows,
  };
}
