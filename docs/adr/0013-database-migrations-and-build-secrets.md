# ADR-0013: Database migrations and build secrets

| | |
| --- | --- |
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Depends on** | [ADR-0011](./0011-postgres-standalone-database-and-backups.md), [ADR-0012](./0012-dokploy-as-a-second-host.md) |
| **Issues** | #183, #185, #207 |

## Context

A Vercel build may combine `prisma migrate deploy && next build`. A Docker
build can reuse cached layers and has no guarantee of reaching the private
Postgres network. Moving migrations into the web entry point would risk
taking the site down. [Coolify stops the previous Compose containers before
starting replacements](https://github.com/coollabsio/coolify/blob/main/app/Jobs/ApplicationDeploymentJob.php#L1026-L1043).
[Dokploy runs Compose detached](../spikes/dokploy-api.md) and can remove
orphan containers in the same project.

## Decision

### Run migrations in their own Compose application

Keep schema version 1. All four additions are optional for manifests from
0.1 through 0.5.

- `database.migrations` selects `prisma` (local `prisma migrate deploy`),
  `drizzle` (local `drizzle-kit migrate`) or an argv array such as
  `["node", "scripts/migrate.mjs"]`. No shell interpolation. Use names and
  paths only. Omission keeps the previous behaviour. Explicit `null` keeps
  automatic migrations off across `init --update`.
- `target.coolify.migrationUuid` and `target.dokploy.migrationId` identify
  the dedicated application on the selected host. Save its id on creation,
  including when the first job fails. Reject reuse of the web id.
- `environment.variables[].build` opts a server variable into the build.

For managed Postgres, `init` looks for Prisma or Drizzle SQL history in
standard directories or explicit deploy commands in package scripts.
Installing a client or generating it alone is insufficient. When both tools
match, warn and leave the choice to the operator. Preserve explicit choices
on update. Never generate, baseline or edit SQL.

`init` warns and `plan` and `deploy` stop for recognised migration, reset or
push commands in install and build scripts, including common package-script
calls. Split the script in the repository. Keep client generation and
`next build`, and review custom wrappers since static detection cannot
interpret arbitrary shell or application code. A push or reset is never
promoted to a production migration.

The [0.7 follow-up](../spikes/migrations-workspaces-0.7.md) traces named
package scripts and local JS/TS wrappers without executing them. It reports
direct, conditional and unresolved migration risks in `data.migrationRisks`
on `init` and failed `plan`. A wrapper that exits successfully when the URL
is missing can skip the only schema update. Stop planning and deployment
until the hook is resolved. Detection never assigns a custom deployment
command. [ADR-0017](./0017-reviewed-fixes.md) defines separate approvals for
one reviewed conditional wrapper and its mandatory runtime URL.
Traversal tracks cycles, bounds script chains to 32 levels and 256 entries,
and limits local wrapper walks to 12 levels and 128 entries per package.
Computed paths and arbitrary shell syntax still require manual review.

On the first deployment and every update, provision or reuse Postgres.
Deploy `.epsylon/docker-compose.migrate.yml` from the same Git source and
branch in a separate project without a domain. Use the dependency stage
including development tools, the repository and a runtime `DATABASE_URL`
with known URL aliases. A fresh run id forces recreation. The `completed`
service depends on the migration exiting successfully. Thus even detached
Compose must wait for the command and return an error on failure. The web
image still contains only the standalone runner.

| Host | How the job runs | How deploy identifies success |
| --- | --- | --- |
| Coolify | Root build context, destination network, same clone credentials. Store the database URL once as a hidden runtime value. | Follow the deployment UUID returned by the API. |
| Dokploy | Context `..` from `.epsylon/`, external `dokploy-network`, dedicated dotenv text. | Compare deployment ids before and after queueing on the migration Compose id, then poll that deployment. |

Only a finished job permits web deployment. This wait is mandatory.
`--wait` also follows the web deployment and probes its URL. On failure,
cancellation, ambiguity or timeout, stop without starting a web deployment.
Report a generic error and keep host response bodies and logs out of CLI
output. A timed-out job may still be running. Inspect the host before retrying.

Disable automatic Git deployments for the two applications when configuring
migrations. Disable existing hooks before the first push. Serialize runs and
keep the branch fixed until both clones complete. Manual host deployments
can bypass this sequence.

### Mount private build inputs

Keep non-secret `NEXT_PUBLIC_*` arguments. For each opted-in server name,
require a value at deployment and use [Compose build secrets](https://docs.docker.com/reference/compose-file/build/#secrets)
and a [BuildKit secret mount](https://docs.docker.com/build/building/secrets/)
on the build script only. Exclude host dotenv files from the source copy.
Enable Coolify build secrets and use Dokploy's Compose environment file.
A fresh, non-secret build id invalidates the build step when secrets rotate.
Server variables remain available at runtime. Reject platform names, host
credentials and public names as build secrets.

## Consequences

- The old application can keep answering after a failed migration. Database
  writes may already have committed. Use backward-compatible steps and
  delay destructive changes until the previous version is retired.
- For a full import, disable migrations, provision the empty database,
  restore schema, data and migration history, then enable migrations and
  deploy pending changes. Keep traffic on the source until verification.
- The second clone and build cost time and storage. Preserve both ids.
  An existing Coolify database with hidden credentials may require setting
  the worker's internal URL once in the dashboard.
- Trust the build script. It can log values or embed them in generated
  files. Secret mounts do not open database network access.

## Verification

The Coolify and Dokploy API tests exercise creation, reuse and failure
against simulated responses. The Docker Compose test runs Prisma against
Postgres, checks both builder and runner history and probes the same web
container after an invalid migration. A separate local Drizzle check used
Dokploy's Compose paths and an isolated external network. The
[0.6 live rehearsal](../dogfood/0.6-runbook.md) exercised both hosts with
Prisma. Two migrations succeeded and a third failed. On both hosts
`deploy --wait` returned exit 1 without printing credentials and the
previous web version still answered with all 42 rows.
