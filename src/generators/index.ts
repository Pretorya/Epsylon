/**
 * Pure generators: manifest to files under `.epsylon/` (ADR-0001).
 */

export type { GeneratedFile } from "./docker.js";
export {
  COMPOSE_RELATIVE_PATH,
  DOCKERFILE_RELATIVE_PATH,
  generateCompose,
  generateDockerFiles,
  generateDockerfile,
  generateLocalCompose,
  LOCAL_COMPOSE_RELATIVE_PATH,
} from "./docker.js";
export { generateMigration, generatePlanFiles, MIGRATION_RELATIVE_PATH } from "./migration.js";
