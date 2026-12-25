# ADR-0006: Deploy credentials, npm packaging, rule catalogue, and strict check

| | |
| --- | --- |
| **Status** | Accepted |
| **Date** | 2026-12-03 |
| **Depends on** | [ADR-0001](./0001-canonical-architecture-and-stack.md), [ADR-0004](./0004-manifest-v1-and-init.md), [ADR-0005](./0005-compliance-check-contract.md) |

## Context

A coherence review found gaps between ADRs, French cadrage, and publishable
artefacts: compliance rules would not ship on `npx`, Coolify auth was unspecified,
cadrage rule #8 (third-party data flows) had no evaluator home, and default `check`
could exit `0` when critical rules were only `unverifiable`.

## Decision

### npm package contents

The published tarball **must** include:

| Path | Role |
| --- | --- |
| `dist/` | Compiled CLI |
| `rules/` | Bundled compliance rule YAML (ADR-0001) |

`package.json` `files` is `["dist", "rules"]`. Runtime resolves bundled rules from
`import.meta.url` relative to the installed package root (works under `npx`).

### Coolify `deploy` credentials and inputs

| Secret / input | Where | Notes |
| --- | --- | --- |
| API token | Process env `COOLIFY_TOKEN` | Required for `deploy`; never in `epsylon.yaml` or `.epsylon/` |
| API base URL | `target.coolify.apiUrl` in manifest **or** env `COOLIFY_URL` | Manifest wins when both set |
| Compose artefacts | `.epsylon/docker-compose.yml` (+ `Dockerfile` as referenced) | Required before deploy |
| Existing app | `target.coolify.applicationUuid` optional | When set, **update** that app instead of creating |

`deploy` uses Coolify API v4 to create or update a **Docker Compose** service,
inject env vars/secrets by name (from manifest `environment.variables`), and
attach a public hostname with TLS. No VPS provisioning.

**Exit semantics:** missing token or compose → `error` with code `DEPLOY_PREREQUISITE`.

**Idempotency (MVP):** second `deploy` with same `applicationUuid` updates env and
compose payload; domain attachment is skipped if unchanged (implementation detail).

### MVP compliance rule catalogue (cadrage §6)

Rules ship as `rules/*.yaml`. Initial IDs map to cadrage intent:

| ID | Cadrage # | Severity (default) | Primary evidence |
| --- | --- | --- | --- |
| `secrets-not-in-repo` | 1 | error | **static** — scan `.epsylon/` + manifest |
| `tls-public-entrypoints` | 2 | error | **static** — compose / labels |
| `database-not-public` | 3 | error | **static** — compose ports |
| `data-volumes-identified` | 4 | warning | **static** + **declared** `compliance` |
| `encryption-at-rest` | 4 | warning | **declared** |
| `backups-eu` | 5 | warning | **declared** `compliance.backup`; **mixed** with `target.coolify.backup` ([ADR-0011](./0011-postgres-standalone-database-and-backups.md)) |
| `hosting-region-eu` | 6 | error | **declared** `compliance.hosting.region`; future **static** if manifest matches host metadata |
| `log-retention-bounded` | 7 | info | **declared** `compliance.logging` |
| `third-party-data-eu` | 8 | warning | **static** — dependency scan (see below) |

Per-rule `evidence` on results follows ADR-0005 (`static` \| `declared` \| `mixed`).

### Rule #8 — third-party services (dependency scan)

- Evaluator reads `package.json` dependencies against a **bundled catalogue**
  (`rules/catalog/third-party-saas.yaml` or embedded list) of known non-EU or
  data-exporting SDKs (analytics, error tracking, email, auth).
- Since 0.6 (#188), one catalogue entry groups all the known SDKs of a service.
  Match exact names in `dependencies` and `devDependencies` and report each
  service once, with regional checks from dated provider documentation.
  A match yields `fail` at severity `warning`. We accept the wider CI impact
  and keep the exit policy of ADR-0005. No SDK configuration is inspected.
  A pass only covers the known names and any declared object storage region.
- Vercel vendor packages remain in manifest `vercel.vendorServices` with
  `impact: blocking | advisory` (ADR-0004 amendment) for `plan` / runbook.

### `check --strict`

Default behaviour (ADR-0005) stays: all `unverifiable` on error-severity rules
still yields exit `0`.

With **`check --strict`**:

- Any **`unverifiable`** result on a rule with severity **`error`** is treated as
  **`fail`** for global status aggregation.
- Exit code follows ADR-0005 after that promotion (`error` or `partial`).
- Recommended for release/CI pipelines that must not pass without evidence.

JSON `data` includes `strict: true` when the flag is set.

### `init` when the stack is unsupported

If detectors conclude the repo is **not** Next.js (ADR-0001 scope):

- Do **not** write `epsylon.yaml`.
- Exit **`1`**, human message + JSON `errors[]` code `UNSUPPORTED_STACK`.
- Optional `data.detectedFramework` when inferable (e.g. `remix`).

### `vercel.vendorServices[].impact`

Replace boolean `blocking` with enum **`impact`**:

- `blocking` — migration cannot complete without replacement (e.g. `@vercel/kv`).
- `advisory` — requires runbook attention but not a hard stop (e.g.
  `@vercel/analytics`).

Zod v1 schema update is part of manifest implementation (no new `schemaVersion`).

## Consequences

- Publishing without `rules/` in `files` is a release blocker.
- Document `COOLIFY_TOKEN` in user-facing deploy guide when written.
- CI templates should document `epsylon check --strict`.
- French cadrage aligned: check output terminal + JSON only at MVP; artefacts under
  `.epsylon/`.

## Follow-ups

- Implement rule YAML files and catalog when building `check`.
- Coolify API spike recorded in implementation notes or ADR amendment after spike.
