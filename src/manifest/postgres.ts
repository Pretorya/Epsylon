import type { ManifestV1 } from "./schema.js";

/** Pre-0.6 manifests use the same official image as before (ADR-0011). */
export const DEFAULT_POSTGRES_MAJOR = 16;

export function postgresMajor(manifest: ManifestV1): number {
  return manifest.database.postgres.major ?? DEFAULT_POSTGRES_MAJOR;
}

export function postgresImage(major: number): string {
  return `postgres:${major}-alpine`;
}

/** Keep only the major. Never expose a registry URL or credentials in status or diagnostics. */
export function imageMajor(image: unknown): number | null {
  if (typeof image !== "string") return null;
  const tag = image.split("@")[0]?.split("/").at(-1)?.split(":")[1];
  const major = tag?.match(/^(?:pg)?(\d{1,2})(?:[.-]|$)/)?.[1];
  return major ? Number(major) : null;
}

/** The reviewed Drizzle wrapper must receive its managed URL even if the script permits a skip. */
export const conditionalJob = ["./node_modules/.bin/tsx", "lib/db/migrate.ts"];

export function isConditionalJob(job: ManifestV1["database"]["migrations"]) {
  return (
    Array.isArray(job) &&
    job.length === conditionalJob.length &&
    conditionalJob.every((arg, i) => arg === job[i])
  );
}
