# Changelog

All notable changes to the published npm package are documented here.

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

[0.3.0]: https://github.com/Pretorya/Epsylon/releases/tag/v0.3.0
[0.2.0]: https://github.com/Pretorya/Epsylon/releases/tag/v0.2.0
[0.1.1]: https://github.com/Pretorya/Epsylon/releases/tag/v0.1.1
[0.1.0]: https://github.com/Pretorya/Epsylon/releases/tag/v0.1.0
