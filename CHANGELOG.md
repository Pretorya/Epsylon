# Changelog

All notable changes to the published npm package are documented here.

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

[0.1.1]: https://github.com/Pretorya/Epsylon/releases/tag/v0.1.1
[0.1.0]: https://github.com/Pretorya/Epsylon/releases/tag/v0.1.0
