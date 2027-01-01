import type { CommandStep } from "./stub.js";

/** The commands, in the order a migration runs them. `status` reads what `deploy` created. */
export const steps = [
  {
    name: "doctor",
    description: "Check local tools and project compatibility without writing files",
  },
  {
    name: "fix",
    description:
      "Review Next.js settings, build inputs or migration hooks and apply one approved edit",
  },
  { name: "init", description: "Analyse the repository and write epsylon.yaml" },
  {
    name: "plan",
    description: "Generate the Dockerfile, docker-compose.yml and migration runbook",
  },
  { name: "check", description: "Run the compliance checks and print a report" },
  {
    name: "build",
    description: "Build the planned image locally and optionally smoke-test it with Docker",
  },
  {
    name: "deploy",
    description: "Deploy the generated configuration to a Coolify or Dokploy instance",
  },
  { name: "status", description: "Show the deployed application and its last deployment" },
] as const satisfies readonly CommandStep[];

export type StepName = (typeof steps)[number]["name"];

export function stepByName(name: StepName): CommandStep {
  const step = steps.find((candidate) => candidate.name === name);
  if (step === undefined) {
    throw new Error(`unknown command: ${name}`);
  }
  return step;
}
