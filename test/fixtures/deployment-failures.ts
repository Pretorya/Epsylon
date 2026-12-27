// Synthetic responses using reserved names and deliberately fake credentials.
export const coolifyFailure = {
  status: "failed",
  logs: JSON.stringify([
    {output:"Authorization: Bearer synthetic-token"},
    {output:"ERR_PNPM_OUTDATED_LOCKFILE Cannot install with frozen-lockfile"},
  ]),
};
export const dokployFailure = "DATABASE_URL=postgresql://demo:synthetic-password@db/demo\nError: listen EADDRINUSE: address already in use";
export const nestedFailure = {
  message:"Request failed, Bearer synthetic-token",
  data: {cause:{error:{message:"@prisma/client did not initialize yet. Please run prisma generate."}}},
  errors: {env:["postgres://demo:synthetic-password@db/demo", "API_TOKEN=synthetic-secret"]},
};
