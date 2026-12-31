# Architecture Decision Records

This directory is the **canonical** technical documentation for Epsylon. All new
architecture and stack decisions are recorded here in English.

Older French design notes in [`docs/cadrage-mvp.md`](../cadrage-mvp.md) and
[`docs/cheminement-et-choix.md`](../cheminement-et-choix.md) remain useful context
but must not contradict ADRs. When they conflict, the ADR wins; migrate or update
the French docs when behaviour is implemented.

## Index

| ADR | Title | Status |
| --- | --- | --- |
| [0001](./0001-canonical-architecture-and-stack.md) | Canonical architecture and stack | Accepted |
| [0002](./0002-manifest-and-epsylon-yaml.md) | Manifest (`epsylon.yaml`) and validation | Accepted |
| [0003](./0003-json-output-contract.md) | Machine-readable CLI output (`--json`) | Accepted |
| [0004](./0004-manifest-v1-and-init.md) | Manifest schema v1 and `init` behaviour | Accepted |
| [0005](./0005-compliance-check-contract.md) | Compliance `check` contract | Accepted |
| [0006](./0006-deploy-packaging-and-governance.md) | Deploy auth, npm `rules/`, rule catalogue, `--strict` | Accepted |
| [0007](./0007-private-git-source.md) | Private git source for `deploy` (deploy key) | Accepted |
| [0008](./0008-encryption-at-rest-manifest-field.md) | Encryption-at-rest field in the manifest | Accepted |
| [0009](./0009-vercel-crons-as-coolify-scheduled-tasks.md) | Vercel crons as Coolify scheduled tasks | Accepted |
| [0010](./0010-init-update-manifest-merge.md) | `init --update` and manifest merge rules | Accepted |
| [0011](./0011-postgres-standalone-database-and-backups.md) | Postgres as a standalone Coolify database, backed up to S3 | Accepted |
| [0012](./0012-dokploy-as-a-second-host.md) | Dokploy as a second deployment host | Accepted |
| [0013](./0013-database-migrations-and-build-secrets.md) | Database migrations and build secrets | Accepted |
| [0014](./0014-pnpm-workspaces.md) | One Next.js app per pnpm workspace manifest | Accepted |
| [0015](./0015-dokploy-server-selection.md) | Select an existing Dokploy deployment server | Accepted |
| [0016](./0016-next-config-edits.md) | Reviewed Next.js configuration edits | Accepted |
| [0017](./0017-reviewed-fixes.md) | Preview and apply a reviewed fix | Accepted |
| [0018](./0018-local-build.md) | Local image and isolated smoke test | Accepted |
| [0019](./0019-readiness.md) | Local deployment readiness | Accepted |

## Implementation tracking

The four MVP commands shipped in [0.1.0](../release/0.1.0.md) (tag `v0.1.0`, npm `epsylon@0.1.0`). MVP backlog (closed):
[mvp-github-issues.md](../implementation/mvp-github-issues.md) (issues
[#4–#18](https://github.com/Pretorya/Epsylon/issues/4)).

The 0.1 release issues (closed) are
[v0.1-github-issues.md](../implementation/v0.1-github-issues.md) (issues
[#38–#43](https://github.com/Pretorya/Epsylon/issues/38)). `deploy` clones a public
git repository as a Docker Compose application
([coolify-build-context.md](../spikes/coolify-build-context.md)). The operator
guide is [deploy.md](../deploy.md).

Run
[create-mvp-github-metadata.sh](../../.github/scripts/create-mvp-github-metadata.sh)
once to add milestone `MVP implementation` and `area:*` labels if missing.

## Implementation readiness

| Milestone | ADRs | Notes |
| --- | --- | --- |
| `init` + Zod | 0002, 0004, 0006 | Released in 0.1.0. Refuse/`--force`, `UNSUPPORTED_STACK`, `impact` on vendor services |
| `plan` | 0001, 0004 | Released in 0.1.0. Output under `.epsylon/` |
| `check` | 0005, 0006 | Released in 0.1.0. `evidence`, bundled `rules/`, `--strict`, rule IDs |
| `deploy` | 0001, 0006 | Released in 0.1.0. Git clone, saved `applicationUuid`. Guide: [deploy.md](../deploy.md) |
| 0.1 | 0001, 0006 | Released. Saved uuid, build context, deploy guide, dogfood on Coolify v4; see [release 0.1.0](../release/0.1.0.md) |
| Release | 0006 | Published to npm as `epsylon@0.1.0`; `files` includes `dist` + `rules` |

## Format

Each ADR uses:

- **Status** — Proposed, Accepted, Deprecated, Superseded
- **Context** — Forces and constraints
- **Decision** — What we chose
- **Consequences** — Trade-offs and follow-ups

```bash
# Next number: 0020
```
