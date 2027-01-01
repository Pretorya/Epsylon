# Deploy a Next.js app to Dokploy

English · [Français](deploy-dokploy.fr.md)

This guide covers what is specific to Dokploy. The commands, `--env-file`,
`--wait`, `--json` and `check --strict` work as described in the
[Coolify guide](deploy.md). It does not certify GDPR compliance: `check`
reports technical gaps only.

## What is supported

Epsylon 0.9.0 supports local deployment on self-hosted Dokploy and
deployment to an existing server on self-hosted Dokploy or Dokploy Cloud.
The [0.9 rehearsal](dogfood/0.9-runbook.md) covered Dokploy v0.31.12
locally and over SSH, plus Cloud v0.32.1. Both remote paths passed the
scheduled S3 restore checks. The [0.7 rehearsal](dogfood/0.7-runbook.md)
records the earlier Cloud v0.32.0 tests. See the [Cloud v0.32.1 timer checks](dogfood/0.8-runbook.md#cloud-timer-observations)
for the separate pause and schedule edit procedure. For an existing local
app, [keep your IDs](release/upgrade-0.9.md)
and leave `serverId` unset. Changing it does not move your data.

Swarm stacks are not supported. Epsylon does not move an application from
Coolify to Dokploy.

## Order

Install [Epsylon 0.9.0](release/0.9.0.md) with Node.js 24 or later.
For an existing project, replace initialization with an
`epsylon init --update --dry-run` preview and a reviewed update.
Use test inputs for the [local image](deploy.md#local-image). The
optional build proxy stays local. A smoke test cannot check your
Dokploy server or backup jobs.

```bash
npm install -g epsylon@0.9.0
epsylon doctor
epsylon fix
epsylon init --target dokploy
# For a remote server, set target.dokploy.serverId in epsylon.yaml
epsylon plan
epsylon check
# Optional with local Docker and test inputs
epsylon build --smoke
# Review, commit and push generated files before deploying.
epsylon deploy --dry-run
epsylon deploy --wait
```

`init --target dokploy` writes a `target.dokploy` block in `epsylon.yaml`.
`deploy` saves the ids of what it creates there, in quotes: keep them, because
YAML reads an id such as `12e5` as a number. `init --force` keeps the host of
the file it replaces, unless you pass `--target`.

```yaml
target:
  dokploy:
    apiUrl: null        # or DOKPLOY_URL
    serverId: null      # optional, local deployment
    composeId: null     # the application, saved by deploy
    postgresId: null    # the database, saved by deploy
```

The generated Compose file belongs to one host: Dokploy resolves
`build.context` from `.epsylon/`, Coolify from the root of the repository.
After a change of host, run `epsylon plan` again and commit.

Before deploying, [build the planned image locally](deploy.md#local-image) with `epsylon build`. Add `--smoke` to test startup against empty, temporary PostgreSQL.

## Preview a deployment

After `epsylon plan`, run `epsylon deploy --dry-run` or
`epsylon deploy --dry-run --env-file .env.production --json`. Supply the
usual deployment inputs, including `DOKPLOY_URL` and `DOKPLOY_API_KEY`.
Epsylon authenticates reads of the instance settings, selected server,
projects, saved Compose applications and environments, domains, Postgres,
backups and schedules as needed. Invalid inputs, authentication failures
and unverifiable placement stop the preview with exit 1.

`--cwd` and `--take-over-domain` work as for a real deployment.
`--create-database` only affects Coolify. Combining `--wait` or `--timeout`
with `--dry-run` is an error. The preview never edits files, uploads app
values, starts a build, runs migrations or probes the site.

Example excerpts from an update, first in the terminal and then one entry
from `data.changes`. JSON includes `data.dryRun: true` and `data.serverId`
(`null` for local placement).

```text
Dry run — Dokploy, server local, environment env-1
  unchanged database: Postgres pg-1
  update application: shop (web-1) and deploy
  update environment: Application variables [API_SECRET]
  unchanged domain: https://shop.example.com
  create cron: /sync (0 1 * * *)
```

```json
{"resource":"environment","action":"update","detail":"Application variables","variables":["API_SECRET"]}
```

`delete` indicates a stale managed task or duplicate schedule. `unknown`
can mean missing backup information, an unverified S3 destination or
pending SQL migrations. Epsylon never requests destination credentials.
The preview cannot guarantee write access or a successful build. Read
`data.warnings` before deploying.

### Diagnose a failed deployment

`epsylon deploy --wait` follows the web deployment. Epsylon also follows
migrations without `--wait`. After a failure it requests the last 100 lines
of that deployment with `deployment.readLogs`. It returns fixed guidance
only, including in `errors[].message` (`DEPLOY_FAILED`, exit 1).

For example, `EADDRINUSE` points to startup. Check the start command and
which process binds port 3000. For a Prisma `P3018` error, inspect the failed
SQL and migration history before retrying. When logs are unavailable or
ambiguous, open **Deployments** on the web or migration Compose application
and match the reported deployment ID. See also the [Coolify guide](deploy.md#diagnose-a-failed-deployment)
for lockfile, Prisma Client and missing variable examples.

### Verify application health

```sh
epsylon deploy --wait --probe --probe-path /api/health/readiness --expect-status 200,204
```

The check uses the new web Compose ID and the live workload server,
including on Dokploy Cloud. It runs only after a successful deployment
and shares the remaining wait budget. A deployment failure returns
`DEPLOY_FAILED`. A failed check returns `PROBE_FAILED` and preserves
the IDs and finished state. Both exit 1. Check `data.health` for pending
DNS or TLS and `data.diagnostic` for the stage, evidence and next step.

After a 5xx the optional `deployment.readLogs` read targets this deployment
ID. These logs may cover only the build. Check the live container for
runtime errors, especially Prisma `P1001` and missing variables. Restricted
log access never replaces the initial failure. See the [health workflow](deploy.md#verify-the-application-after-deployment)
for retry limits, troubleshooting and verification without redeploying.

## Server selection

Omit `serverId` or leave it `null` to deploy locally when the instance allows
it. Existing local manifests keep working. Dokploy Cloud and instances with
`remoteServersOnly` enabled require an explicit ID, even with one visible
server. Copy the ID of an existing deployment server from Dokploy and quote it
in `epsylon.yaml`. The following example selects a remote server.

```yaml
target:
  dokploy:
    apiUrl: null
    serverId: "srv_eu_1"
    composeId: null
```

`init --update` preserves your selection. `DOKPLOY_ENVIRONMENT_ID` selects
the project environment independently. No flag, environment variable or
server list order overrides `serverId`.

Before any writes, `deploy` checks the instance mode and reads the selected
server with `server.one`. It must match the ID, have type `deploy` and be
`active`. On `DEPLOY_PREREQUISITE`, check the following.

- If the mode is unknown, check the API URL, version and settings read access.
- For a 404, verify the ID and the server's visibility to the API key. For
  401 or 403, check the indicated permission and organization membership.
  If authentication fails, verify `DOKPLOY_URL` and `DOKPLOY_API_KEY`.
- For a 429, wait before retrying.

### Placement and recovery

The web application, Postgres and the migration worker must share a Dokploy
environment, a deployment server and the private `dokploy-network`. The key
needs read access to the project and each saved resource, and permission to
create or update the services. On a local deployment the create requests omit
`serverId`. The remote path sends the same explicit ID for all three resources.
Provision the server and configure SSH in Dokploy before deploying.
Epsylon does not set up servers or require your server's SSH private key.

On each attempt, `deploy` checks `composeId`, `postgresId` and `migrationId`
before the first write, including a retry after partial creation. Keep these
IDs in `epsylon.yaml`. Each new ID is saved before configuration continues.
The web rollout waits for a successful migration. If a migration fails, inspect
the migration deployment, correct the cause and retry `epsylon deploy --wait`.

If a resource is missing or its placement differs or cannot be verified,
check the named ID in the Dokploy project, restore access and confirm
`DOKPLOY_ENVIRONMENT_ID` and `target.dokploy.serverId`. Restore the original
selection before retrying. Clearing IDs can create duplicate resources or an
empty database. Moving servers requires a separate data migration. Epsylon
never relocates resources or falls back to local deployment.

## Before the first deploy

In Dokploy:

1. Create a project. `deploy` uses its default environment.
2. Create an API key (Profile, API/CLI Keys).
3. For a private repository, create a key pair for it, add the public key to
   the repository as a **read-only deploy key**, and the pair to Dokploy (SSH
   Keys).

In the repository, add `.epsylon/.env` to `.dockerignore`. Dokploy writes the
variables to that file in its clone before the build, and `COPY . .` would take
it into the build layers. The final image does not contain it.

## Migrations and build secrets

Review [install and build commands](deploy.md#install-and-build-commands)
before deploying. Check Vercel overrides in `.epsylon/MIGRATION.md` and
verify the selected lockfile at the repository root.

The same [workspace generation](deploy.md#shared-prisma-clients)
and [migration checks](deploy.md#schema-migrations) apply on Dokploy.
Check `stack.prismaGenerators` after `init --update`. Resolve any
`data.migrationRisks` before building. A wrapper that silently skips
migrations when credentials are missing must fail in the deployment job.

With managed Postgres, review `database.migrations` after `init` or
`init --update`. Choose `prisma`, `drizzle`, a command such as
`["node", "scripts/migrate.mjs"]` or `null` to skip. Move migrations out
of install and build scripts. Keep `prisma generate` and `next build`.
Disable existing Git deployment hooks before pushing. Run `plan` and push
the migration history, tool configuration, lockfile and generated files.

On each `deploy`, including the first, Dokploy runs
`.epsylon/docker-compose.migrate.yml` in a dedicated Compose project on
`dokploy-network` without a domain. Keep `target.dokploy.migrationId`.
Epsylon disables automatic Git deployments for both applications when
configuring migrations. Keep the branch stable and deploy one revision at
a time. Even without `--wait`, a failed migration blocks web deployment.
Check the migration project in Dokploy before retrying. Keep schema changes
compatible with the serving version. There is no automatic SQL rollback.

For “Copy the data”, the dump already includes the schema. Set
`database.migrations: null`, plan, push and deploy to provision an empty
database. Restore the dump and migration history before enabling migrations
and repeating the deployment. Keep traffic on the old site until verified.

In 0.9, review [migration hooks](deploy.md#schema-migrations) before
deployment. Use `epsylon fix --build-inputs` after `init` to review build
access and `epsylon fix --build-input NAME` to preview one change.

Set `build: true` on a server entry under `environment.variables` when
`next build` needs it. Supply the value at each deploy through the shell or
`--env-file`. Compose reads Dokploy's `.epsylon/.env` and BuildKit mounts
the secret during the build script. Use a recent builder with secret
environment mounts and `COPY --exclude`. Keep values out of logs and
generated pages. See the [example](deploy.md#server-variables-during-the-build).

Review the source and confidence reported by `init` and `plan`
(`data.buildInputs` in JSON). A possible input may be conditional.
Keep database URLs private. If prerendering queries Postgres, the builder
also needs network access. Prefer querying at request time.

## Environment

Set these in the process environment. None of them are written to
`epsylon.yaml` or `.epsylon/`.

| Variable | Required | Role |
| --- | --- | --- |
| `DOKPLOY_API_KEY` | yes | API key. Never copied onto the application. |
| `DOKPLOY_URL` | when `target.dokploy.apiUrl` is null | Dokploy origin, for example `https://dokploy.example.com`. Use `https://`: `deploy` warns on `http://` to another machine, because the key and the secrets would cross the network in clear text. |
| `DOKPLOY_DOMAIN` | yes | Public hostname, without a path or a port. |
| `EPSYLON_GIT_REPOSITORY` | yes | Git URL Dokploy clones. With an SSH key, the SSH form (a github.com HTTPS URL is converted). |
| `EPSYLON_GIT_BRANCH` | yes | Branch that already contains `.epsylon/`. |
| `DOKPLOY_ENVIRONMENT_ID` | when the key sees more than one project | Where to create the application. It is in the address of the environment's page, after `/environment/`. |
| `DOKPLOY_SSH_KEY_ID` | for a private repository | Id of an SSH key stored in Dokploy. |

This lists the SSH keys by id, without their private part:

```bash
curl -fsS -H "x-api-key: $DOKPLOY_API_KEY" "$DOKPLOY_URL/api/sshKey.all" \
  | node -e 'for (const { sshKeyId, name } of JSON.parse(require("node:fs").readFileSync(0))) console.log(sshKeyId, name)'
```

## What `deploy` does

- **Application.** One Docker Compose application, cloned from git. `--wait`
  follows the deployment until the URL answers.
- **Variables.** Dokploy keeps them as one text. `deploy` sets the ones it has
  a value for and leaves the rest, including the variables and comments you
  added. It refuses, by name, a value that contains `${` (Docker Compose would
  replace it), a carriage return, or `'`, `"` and a backtick together. Dokploy
  does not lock secrets: anyone with access to the application can read them.
- **Domain.** `deploy` attaches `DOKPLOY_DOMAIN` with HTTPS and Let's Encrypt.
  It never removes a domain: after the cutover, remove the test hostname in
  Dokploy yourself.
- **Hostname already used.** Dokploy does not warn about this, and the
  application deployed last can receive all the traffic. `deploy` searches the
  instance first and stops, naming the other service. `--take-over-domain`
  attaches the hostname anyway. A key with limited access does not see every
  service.
- **Crons.** One scheduled task per entry of `vercel.crons`, named
  `epsylon cron <path>`, in UTC as on Vercel. A task you paused stays paused,
  and the ones you created are left alone.

## Postgres

Before provisioning, set `database.postgres.major` to an integer from 15
through 19 and run `epsylon plan`. Choose a major at least as recent as the
source. Dokploy mounts the versioned data directory from Postgres 18 onward,
for example `/var/lib/postgresql/18/docker`. A version mismatch stops
`deploy` and appears as `database-version` in `status --drift`. Epsylon never
upgrades a database. See [Postgres detection and image choices](deploy.md#postgres).

When detected, `DATABASE_URL_UNPOOLED`, `DIRECT_URL` and `DIRECT_DATABASE_URL`
use the primary database. The next deploy restores missing aliases.
`status --drift` checks each name. Replica URLs stay separate.

When `init` detected Postgres, `deploy` creates `<project.name>-postgres`
(`postgres:16-alpine` by default) with no external port, starts it, and sets the
connection variables on the application. It never changes or deletes an existing
database, and stops when the database has an external port.

If you delete a connection variable in Dokploy, the next `deploy` sets it
again. `--create-database` is for Coolify and changes nothing here.

Any service of the instance that is on Dokploy's shared network can reach the
database's port. It still needs the password.

### Backups

Create the S3 destination in Dokploy first (S3 Destinations), then add:

```yaml
target:
  dokploy:
    backup:
      destinationId: "<id>"
      schedule: "0 3 * * *" # five fields, the Dokploy server's time zone
      keepLast: 30          # a number of dumps, not of days
compliance:
  backup:
    destinationRegion: FR   # where the bucket is; must be in the EU
```

This lists the destinations by id. Dokploy's answer also contains their secret
keys, so keep the filter:

```bash
curl -fsS -H "x-api-key: $DOKPLOY_API_KEY" "$DOKPLOY_URL/api/destination.all" \
  | node -e 'for (const { destinationId, name, region } of JSON.parse(require("node:fs").readFileSync(0))) console.log(destinationId, name, region)'
```

Epsylon never calls that route. `deploy` keeps one schedule to that
destination, leaves the others alone, and never resumes one you paused.
`status` shows the last run; Dokploy reports neither its size nor its file.

Dokploy's API has no restore. `MIGRATION.md` ("Restore a backup") gives the
screen and the command.

### Checking remote jobs

After the first deploy, run `epsylon status --probe --drift --strict`.
Verify the server and environment of Postgres, the web Compose service
and any migration worker in Dokploy. The backup belongs to that Postgres ID and S3
destination. Each cron belongs to the web Compose ID and runs in the app
container. Do not attach jobs to the migration worker or control plane.

1. Check read and write permissions for backups and schedules, including
   cleanup of duplicates. Check the Dokploy version if an operation is
   unavailable. Resolve conflicting ownership or incomplete lists in the
   panel before retrying. Keep the saved resource IDs.
2. A backup failure can leave a running database. A cron failure can leave a
   deployment in progress. Inspect its state, then rerun `epsylon deploy`.
   Confirm one job per cron path and one backup for the selected destination.
   Check for paused jobs and verify the backup time zone separately from UTC crons.
3. Wait for a scheduled run. Correlate the run time with an authenticated
   request on the web service. Inspect the EU bucket for a fresh, non-empty
   object under the configured prefix (initially `epsylon/`). A successful
   job status alone proves neither delivery nor recoverability. Test a restore
   separately. Do not log headers, connection strings or destination credentials.

### Changing a backup schedule safely

On Dokploy Cloud v0.32.0 a combined pause and schedule change left the old
timer running despite `enabled: false`. Treat the enabled flag as reported
configuration on Cloud and self-hosted instances. `status` shows the most
recent run separately. A paused job can have a successful last run.

1. Record the Postgres, job and destination IDs, retention, time zone and
   old expression. In Dokploy, **pause with the running expression unchanged**.
   Avoid concurrent edits. Allow any in-flight backup to finish.
2. Compare the job history and the S3 keys, sizes and modification times
   before and after **two full intervals of the old schedule**. Include
   upload time. A new run or object needs investigation even if the object
   count stays constant under retention. If the old timer is still active,
   submit the pause again with its original expression and repeat the check.
3. Edit `schedule` in the manifest, review `deploy --dry-run` and deploy.
   For a paused job Epsylon reasserts the old pause and reads it back
   before changing the expression. It checks the resulting configuration
   before deleting duplicates. Check both intervals again. Resume separately
   in Dokploy with the new expression and confirm a scheduled upload.
4. If verification fails, check read and update permissions and the same job
   in Dokploy before retrying. Keep the saved database ID. Never create
   a replacement to resolve an uncertain response.

`data.backup.executionWarning` in `deploy --json` and `status --json` flags
a reported pause. A schedule edit also produces a warning in the deployment
result. Epsylon cannot observe the scheduler or bucket directly. See the
[0.8 rehearsal](dogfood/0.8-runbook.md#backup-timers) for a short live check.

## `status`

For a database-backed health check, use a public path on the application
domain. This example rejects redirects and keeps the live server and TLS
checks. See the [probe options](deploy.md#status) for the JSON fields.

```sh
epsylon status --probe --probe-path /api/health/readiness --expect-status 200,204 --json
```

`status`, `--probe`, `--drift` and `--strict` work as in the
[Coolify guide](deploy.md#status), with these differences:

- `status` reads the live placement, including on Cloud. With `--json`,
  `data.placements` lists each saved resource with `expectedServerId` and
  `observedServerId`. An explicit `null` means local. An absent observed ID
  means unknown. `unverifiable` explains missing or inaccessible metadata.
- `--probe` compares public DNS with the web server's live `ipAddress` from
  `server.one`, even when the manifest selects a different server. It uses
  the API hostname only for verified local placement. HTTPS and certificate
  checks always use the public hostname. With unavailable metadata,
  `data.probe.server.source` is `unavailable` and the probe exits 1 with
  `PROBE_FAILED`. A private address, CDN, proxy or separate ingress can also
  cause a mismatch. Verify the public ingress before changing DNS.
- `--drift` reports `server-mismatch` for each application, database or
  migration worker on a different server. It exits 0 by default. With
  `--strict`, confirmed differences exit 1 with `DRIFT_DETECTED`.
  `data.drift.skipped` lists unverifiable checks. A skipped check alone
  does not trigger strict mode.
- Failures in a row are counted from the last ten runs, all that Dokploy keeps.
- `--drift` does not see another service that took your hostname.

With `--json`, `data.host` is `dokploy`. The other fields keep their names:
`serviceUuid`, `applicationUuid` and `database.uuid` hold Dokploy ids.

## Cutover

Follow the "Cutover" checklist of `MIGRATION.md`. Copying the data needs SSH
access to the Dokploy server, because its API has no import.

Once DNS points at the server, **reload Traefik** (Web Server, Traefik, Reload) if
the certificate stays untrusted. Traefik asks for it when the hostname is
attached, fails while DNS is still on Vercel, and does not try again by itself.
