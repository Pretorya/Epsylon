/**
 * Pure generators: manifest to files under `.epsylon/` (ADR-0001).
 * The runbook arrives with `plan`.
 */

export type { GeneratedFile } from "./docker.js";
export {
  COMPOSE_RELATIVE_PATH,
  DOCKERFILE_RELATIVE_PATH,
  generateCompose,
  generateDockerFiles,
  generateDockerfile,
} from "./docker.js";
