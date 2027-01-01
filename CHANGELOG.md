# Changelog

All notable changes to the published npm package are documented here.

## [0.9.0]

Review changes before editing the app and test the planned image locally
before deploying it. See the [release notes](docs/release/0.9.0.md) and
the upgrade guides in [English](docs/release/upgrade-0.9.md) and
[French](docs/release/upgrade-0.9.fr.md).

### Added

- `epsylon fix` previews a single Next.js configuration edit, including supported BotID and Fumadocs wrappers. Apply the reviewed ID in the same checkout. Stale proposals are rejected (#261–#263).
- Review private build access one variable at a time with `fix --build-inputs` and `fix --build-input NAME`. Use `fix --migrations` to move supported migration hooks into a separate job while retaining client generation and reviewed conditional behavior (#265, #285, #287).
- `fix --lockfile` diagnoses conflicts offline. Standalone public npm projects can explicitly allow network access to review a repair and verify a clean frozen install before replacement (#264, #286).
- `epsylon build` builds the planned runner with local Docker. Add `--smoke` for an isolated HTTP probe with disposable PostgreSQL when managed. Use `--artifact-proxy` for an approved dependency proxy during a local build (#271, #272, #288).
- `doctor` reports deployment readiness, distinguishes build and runtime inputs, and identifies possible database access during prerendering. Use `--build-result` for local evidence or `--build-log` to diagnose SWC and Prisma failures (#267–#269, #273).

### Upgrade considerations

- Keep your schema v1 manifest and saved host IDs. Review `init --update --dry-run` and regenerate the plan. Unresolved database mutations can block planning. Standalone output remains required (#266, #274).
- The [ten-app comparison](docs/spikes/public-apps-0.9.md) reached eight configured builds and six verified PostgreSQL runs. The untouched, assisted and HTTP targets were missed. The [live rehearsal](docs/dogfood/0.9-runbook.md) covered four deployment paths and two S3 restores (#270, #275, #276).

## [0.8.0] - 2026-12-29

Read the [release notes](docs/release/0.8.0.md) and the
[upgrade checklist](docs/release/upgrade-0.8.md) before updating a deployment.

### Added

- `doctor` checks standalone Next.js settings, Prisma engine and Alpine compatibility, and database access during builds or prerendering. Review the proposed change with `init --fix-next`. Applying it requires the matching preview ID (#235–#238).
- Choose an HTTP route and accepted status codes for `status --probe` and `deploy --wait --probe`. Failed waits include startup diagnostics and a suggested next step when evidence is available (#242–#244).

### Changed

- Dokploy rechecks backup ownership and configuration around updates. Editing a paused schedule keeps it paused. Verify the actual timer independently in job history and S3 (#245).
- Documented PostgreSQL recovery, the upgrade matrix, and the ten-app comparison. Eight configured images built. All ten untouched builds remain blocked or failed (#239–#241, #246–#249).

## [0.7.0] - 2026-12-28

Use `epsylon doctor` to check an app locally and `epsylon deploy --dry-run`
to preview changes on the host. Dokploy deployments now support existing
remote servers. Read the [upgrade notes](docs/release/0.7.0.md) before
regenerating files for an existing project.

### Added

- Check local prerequisites, lockfiles, build inputs and migration risks with `doctor`. It works without a manifest or provider credentials (#217).
- Preview authenticated provider changes on Coolify and Dokploy without writing. Use `deploy --wait` for guidance on common install, build, migration and startup failures (#218, #219).
- Select an existing Dokploy deployment server with `target.dokploy.serverId`. The web service, migration worker and private Postgres share one placement. `status --probe --drift` checks live placement and the workload address. Remote schedules and backups follow the selected services (#175, #212–#216).

### Changed

- `init` and `plan` explain possible and confirmed build inputs. Secrets still require explicit opt-in. Review Vercel command overrides, conflicting lockfiles and package manager mismatches before building (#206, #209, #210).
- **Upgrade impact.** `plan` can now stop on database changes hidden behind chained scripts or conditional migration wrappers. Move reviewed migrations to the separate job before retrying (#207).

### Fixed

- Generate shared Prisma clients in the owning pnpm workspace packages before building the selected app (#208).
- Reduce false ISR warnings from client-side revalidation and generated assets (#211).

The [public benchmark](docs/spikes/public-apps-0.7.md) reached seven configured
images out of ten. The [deployment matrix](docs/dogfood/0.7-runbook.md)
records legacy manifest reuse, failed rollouts and backup restores (#220–#222).

## [0.6.0] - 2026-12-25

This release adds database migrations and private build inputs on both hosts.
Read the [upgrade notes](docs/release/0.6.0.md) before refreshing an existing
manifest. The [live runbook](docs/dogfood/0.6-runbook.md) and
[public app results](docs/spikes/public-apps-0.6.md) record the checks and limits.

### Added

- Run reviewed Prisma, Drizzle or custom migrations in a separate application before deploying the web service. A failed migration blocks rollout. Opt in to BuildKit secrets per variable with `build: true` (#183, #185).
- Choose `database.postgres.major` for a new database. The default stays 16. Epsylon reports version drift and never upgrades the database in place (#186).
- Select a Next.js app in a pnpm workspace with `epsylon init --cwd apps/web` ([#191](https://github.com/Pretorya/Epsylon/issues/191)). Run `init` at the root to list apps. The generated images build shared packages and use the workspace lockfile. See [ADR-0014](docs/adr/0014-pnpm-workspaces.md) for the Next.js tracing setting.

### Changed

- `init` reads Node and package manager constraints, the lockfile format and install inputs. `plan` uses compatible tools and copies the Prisma schema before a client-generating postinstall (#193, #184).
- Optional variables stay unset when absent. Detection distinguishes application reads from examples and tooling. Managed Postgres aliases use the generated connection, and Prisma Accelerate gets a migration warning (#194, #195).
- **CI impact** ([#188](https://github.com/Pretorya/Epsylon/issues/188)). The wider `third-party-data-eu` catalogue can make a previously green pipeline fail. We keep the [ADR-0005](docs/adr/0005-compliance-check-contract.md) exit policy. A matched SDK produces a failed warning and `epsylon check` exits 1 even without `--strict`. When this is the only failure, the JSON status is `partial`. There is no acknowledgement or suppression option. Review the grouped findings and regional settings before upgrading CI. A package match alone cannot establish usage or data location.

### Fixed

- MySQL and SQLite signals no longer create managed Postgres through an ambiguous `DATABASE_URL` (#187).
- `check` accepts a Compose fallback to a variable such as `${DATABASE_URL_UNPOOLED:-${DATABASE_URL}}` while still flagging a plaintext default (#192).
- `init` and `init --update` warn about crons, redirects, headers and rewrites in `vercel.ts` ([#190](https://github.com/Pretorya/Epsylon/issues/190)). Epsylon never executes this configuration and preserves existing entries on update.

- `init` and `init --update` recognise Next.js 16 `proxy` files at the root and in `src/` ([#189](https://github.com/Pretorya/Epsylon/issues/189)). The existing `vercel.edge.middleware` flag covers both conventions. The optional `middlewareFiles` list lets `MIGRATION.md` name the files and give runtime guidance for each. Older schema version 1 manifests remain valid.

## [0.5.0] - 2026-12-23

Dokploy becomes a second host, beside Coolify: the same commands create the application, its Postgres, its backups and its crons on a self-hosted Dokploy. Nothing changes for a Coolify project. Follow the new guide, [docs/deploy-dokploy.md](docs/deploy-dokploy.md). Checked on a live Dokploy and a live Coolify ([#167](https://github.com/Pretorya/Epsylon/issues/167)).

### Added

- **Dokploy as a host** ([ADR-0012](docs/adr/0012-dokploy-as-a-second-host.md)). `epsylon init --target dokploy` writes a `target.dokploy` block instead of `target.coolify`, and the block chooses the host. Self-hosted only, checked on Dokploy v0.31.12.
- **`deploy` on Dokploy** creates or updates a Docker Compose application from a public or private git repository, with HTTPS. It keeps the variables added by hand, and refuses by name a value that Docker Compose would change. It stops when another service of the instance already has the hostname, unless `--take-over-domain` is passed.
- **Postgres and backups on Dokploy.** `deploy` keeps one private Postgres beside the application and, with a `target.dokploy.backup` block (`destinationId`, `schedule`, `keepLast`), a backup schedule to an S3 destination in the EU. A deleted connection variable is set again.
- **Crons, `status`, `--probe` and `--drift` on Dokploy**, as on Coolify. Crons run in UTC.
- `MIGRATION.md` and `check` messages are written for the host of the manifest.
- `deploy --json` and `status --json` add `data.host`: `coolify` or `dokploy`.

### Changed

- `init --force` keeps the host of the manifest it replaces, unless `--target` is passed.
- The command help no longer speaks of Coolify only.

### Compatibility

- `schemaVersion` stays 1 and manifests from 0.1 to 0.4 stay valid. Epsylon 0.4 rejects a manifest with `target.dokploy`.
- Not supported: Dokploy Cloud, applications on a remote server, Swarm stacks, and moving an application from Coolify to Dokploy.

## [0.4.0] - 2026-12-14

After the cutover: Postgres becomes a Coolify database that is backed up to S3 in the EU, `init --update` refreshes a manifest without losing it, `@vercel/kv` and `@vercel/blob` get a migration path, and `status --drift` shows what changed in Coolify. Checked on a live Coolify ([#144](https://github.com/Pretorya/Epsylon/issues/144)).

**Upgrading an application that has Postgres needs a data move**: see Changed, and the [upgrade notes](docs/release/0.4.0.md#upgrade-notes).

### Added

- **`epsylon init --update`** ([ADR-0010](docs/adr/0010-init-update-manifest-merge.md)) merges a new detection into `epsylon.yaml` and keeps `target`, `compliance`, the project name, your variables and the comments outside the lists it rewrites. `--dry-run` prints the changes only.
- **Postgres backups.** With a `target.coolify.backup` block (`storage`, `schedule`, `retentionDays`), `deploy` keeps a Coolify backup schedule to an S3 storage you created. It refuses a destination outside the EU. `status` shows the last run, and `MIGRATION.md` gains "Restore a backup".
- **Valkey for `@vercel/kv`.** `plan` adds a private `kv` service to the Compose file and points `REDIS_URL` (and `KV_URL` when the manifest has it) at it. `deploy` generates its password once.
- **Object storage for `@vercel/blob`.** `init` declares the `S3_*` variables and `compliance.objectStorage.region`; `MIGRATION.md` maps the calls to S3 and gives a copy script, private by default.
- **`status --drift`** lists what differs between `epsylon.yaml` and Coolify: missing variables, domains, cron tasks, the database and its backup. With `--strict` it exits 1 with `DRIFT_DETECTED`.
- `deploy` warns when the Coolify URL is `http://` to another machine: the token and the secrets are then sent in clear text.

### Changed

- **Postgres is a standalone Coolify database** ([ADR-0011](docs/adr/0011-postgres-standalone-database-and-backups.md)) instead of a service in the Compose file. `deploy` creates it, not public, generates its password, sets `DATABASE_URL` and the other detected connection variables, and saves `target.coolify.databaseUuid`.
- **An application deployed by 0.1 to 0.3 with Postgres stops `deploy`** until you pass `--create-database`. Follow "Move Postgres out of the Compose file" in `MIGRATION.md`; it needs no shell on the server.
- With a detected Postgres, a connection variable such as `DATABASE_URL` set in the shell stops `deploy`; in an `--env-file` it is ignored and listed. `POSTGRES_PASSWORD` is no longer needed on Coolify.
- `plan` writes `.epsylon/docker-compose.local.yml`, which adds Postgres for a local run.
- `backups-eu` passes with evidence `mixed` when `deploy` keeps the backup. `third-party-data-eu` also lists `@vercel/blob`. EU regions that start with a country code, such as `fr-par` or `nl-ams`, are accepted.

### Compatibility

- `schemaVersion` stays 1 and manifests from 0.1 to 0.3 stay valid. Epsylon 0.3 rejects a manifest with `databaseUuid`, `backup` or `objectStorage`.
- An external Postgres is not supported by `deploy` when Postgres is detected.

## [0.3.0] - 2026-12-08

From a first deploy to the production cutover: Vercel crons become Coolify scheduled tasks, `vercel.json` routing is converted for `next.config`, values can come from a dotenv file, `MIGRATION.md` gives the Postgres copy and DNS cutover steps, and `status --probe` checks a hostname. Checked end to end on a live Coolify ([#119](https://github.com/Pretorya/Epsylon/issues/119)).

### Added

- **Vercel crons as Coolify scheduled tasks** ([ADR-0009](docs/adr/0009-vercel-crons-as-coolify-scheduled-tasks.md)). After it starts the deployment, `deploy` keeps one task per `vercel.crons` entry, named `epsylon cron <path>`, which calls the path inside the `app` container with `Authorization: Bearer $CRON_SECRET`. It creates, updates and deletes only its own tasks, never re-enables a paused one, and warns when the server is not on UTC. `deploy --json` adds `data.crons`; `status` lists the tasks with their last run. The token needs the `deploy` ability.
- `init` declares `CRON_SECRET` as an optional secret when `vercel.json` has crons.
- **`vercel.json` routing for `next.config`.** `init` also copies `rewrites`. `plan` writes `.epsylon/vercel-routing.mjs` with `redirects()`, `headers()` and `rewrites()` in Next.js format (redirects without `permanent` stay permanent, as on Vercel); `MIGRATION.md` shows how to import it and lists what could not be converted.
- **`deploy --env-file <path>`** reads values from a dotenv file such as the output of `vercel env pull`. Only the manifest's names are read, a value set in the shell wins, values are never printed, and `deploy` warns when git tracks the file. `data.envFile` in JSON.
- **`status --probe [hostname]`** checks that every A and AAAA record points at the Coolify server and that HTTPS answers with a trusted certificate. It exits 1 with `PROBE_FAILED` and the reasons when the hostname is not ready. It never changes DNS.
- **`MIGRATION.md`** gains "Copy the data" (with a detected Postgres: `pg_dump`, `pg_restore` into the Compose service, an exact row count check; no connection string is written) and "Cutover" (a DNS cutover checklist built from the manifest, with a rollback note).

### Changed

- The Coolify client retries reads (`GET`) on network errors and 5xx, three times. Writes are still sent once.
- `COOLIFY_TOKEN` in `docs/deploy.md` lists the abilities it needs: read, write and deploy.

### Compatibility

- `vercel.routing.rewrites` is a new optional manifest field; `schemaVersion` stays 1 and 0.1/0.2 manifests stay valid. Epsylon 0.2 rejects a manifest that has it.
- Rerun `epsylon plan` to get `vercel-routing.mjs` and the new `MIGRATION.md` sections.

## [0.2.0] - 2026-12-08

`deploy` follows the deployment, works with private repositories, and passes `NEXT_PUBLIC_*` variables to the build; a new `status` command. Checked end to end on a live Coolify ([#72](https://github.com/Pretorya/Epsylon/issues/72)).

### Added

- `epsylon deploy --wait [--timeout <seconds>]` waits for the Coolify deployment to finish, then for the public URL to answer 2xx or 3xx, within one deadline (default 900 s). A failed or cancelled deployment, or the deadline, exits 1 with `DEPLOY_FAILED`. `data.wait` in JSON holds the deployment status and the probe result.
- `epsylon status` shows the Coolify application of `epsylon.yaml`, its domains and its last deployment.
- Private repositories through a Coolify deploy key: set `COOLIFY_PRIVATE_KEY_UUID` ([ADR-0007](docs/adr/0007-private-git-source.md)). A `https://github.com/owner/repo` URL is converted to SSH; on another host, give the SSH URL. The key is chosen when the application is created; `deploy` stops instead of switching an existing application between public and key.
- `epsylon deploy --take-over-domain` moves the hostname from another Coolify resource (see Changed).
- `plan` passes the non-secret `NEXT_PUBLIC_*` variables to `next build` as Docker build arguments, so client code sees their values.
- French user documentation: `README.fr.md` and `docs/deploy.fr.md`.

### Changed

- **A hostname already used by another Coolify resource stops `deploy`** with `DEPLOY_PREREQUISITE`, naming that resource. 0.1 forced the override, which left two applications on the hostname and the old one kept answering. Pass `--take-over-domain` to force it; `deploy` then warns that the other resource still lists the hostname.

### Fixed

- An update right after a create no longer fails with `422` while Coolify has not loaded the compose file yet; it is retried without domains.
- `deploy` reads the domain map Coolify returns in `docker_compose_domains`, so it no longer re-sends a domain that is already attached.

## [0.1.1] - 2026-12-07

Fixes for `deploy` found on a live Coolify, a token leak in error messages, and two opt-in additions to `check`.

### Fixed

- `deploy` creates an application from a GitHub repository again. Since 0.1.0 it sent `owner/repo` on create, which current Coolify rejects with `422`; it now sends the clone URL on create and `owner/repo` on update.
- `deploy` sends the environment variables before Coolify builds. 0.1.0 created or updated the application with `instant_deploy`, so a build could start without the variables or with the previous values. It now sends the variables, then starts one deployment with `POST /api/v1/deploy` and prints its id (`deploymentUuid` in JSON).
- A Coolify error body longer than 500 characters could show the start of the API token: the message was cut before the token was redacted. It is now redacted first.
- Coolify validation errors (`422`) now name the rejected fields.
- The `docker compose` command in the generated `MIGRATION.md` adds `--project-directory .`; without it the build context resolved to `.epsylon/` and the build failed.

### Added

- `epsylon check --report [path]` also writes a Markdown compliance report, by default `.epsylon/COMPLIANCE.md`. Exit code and terminal output are unchanged.
- Optional `compliance.encryption.atRest` in `epsylon.yaml` (`provider`, `host`, `application`, `none`, or `null`), so the `encryption-at-rest` rule can pass or fail. `schemaVersion` stays 1. Epsylon 0.1.0 rejects a manifest that sets this block.

### Changed

- The `encryption-at-rest` remediation names the manifest key to set. Bundled rule files no longer start with a stale placeholder comment.

## [0.1.0] - 2026-12-04

First usable release for migrating a Vercel-style Next.js app to Coolify on sovereign infrastructure.

### Added

- `epsylon init` — detect stack and write `epsylon.yaml` (manifest v1).
- `epsylon plan` — generate `.epsylon/Dockerfile`, `docker-compose.yml`, and migration runbook.
- `epsylon check` — compliance rules from bundled `rules/`; `--strict` for CI.
- `epsylon deploy` — create or update a Coolify v4 public Docker Compose application from git.
- Machine-readable `--json` output on all commands.
- Deploy operator documentation and Coolify 0.1 dogfood runbook.

### Fixed (during 0.1 dogfood)

- Compose `expose` instead of host `ports` for TLS static checks.
- Coolify alphanumeric application ids and automatic 409 domain retry.
- Docker builder `corepack enable` for pnpm in Alpine images.
- Normalize duplicated `EPSYLON_GIT_REPOSITORY` values.
- Send GitHub `owner/repo` slug to Coolify to avoid doubled clone URLs.

[0.9.0]: docs/release/0.9.0.md
[0.8.0]: docs/release/0.8.0.md
[0.7.0]: docs/release/0.7.0.md
[0.6.0]: docs/release/0.6.0.md
[0.5.0]: https://github.com/Pretorya/Epsylon/releases/tag/v0.5.0
[0.4.0]: https://github.com/Pretorya/Epsylon/releases/tag/v0.4.0
[0.3.0]: https://github.com/Pretorya/Epsylon/releases/tag/v0.3.0
[0.2.0]: https://github.com/Pretorya/Epsylon/releases/tag/v0.2.0
[0.1.1]: https://github.com/Pretorya/Epsylon/releases/tag/v0.1.1
[0.1.0]: https://github.com/Pretorya/Epsylon/releases/tag/v0.1.0
