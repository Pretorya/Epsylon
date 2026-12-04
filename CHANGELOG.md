# Changelog

All notable changes to the published npm package are documented here.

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

[0.1.0]: https://github.com/Pretorya/Epsylon/releases/tag/v0.1.0
