# ADR-0002: Manifest (`epsylon.yaml`) and validation

| | |
| --- | --- |
| **Status** | Accepted |
| **Date** | 2026-12-02 |
| **Depends on** | [ADR-0001](./0001-canonical-architecture-and-stack.md) |

## Context

`epsylon.yaml` is the pivot of the CLI: `init` writes it, the user may edit it,
and `plan`, `check`, and `deploy` read it. We need a single source of truth for
validation, documentation, and tests.

## Decision

### Validation technology

- Define the manifest with **Zod** in `src/manifest/` (e.g. `schema.ts`).
- Export **JSON Schema** from that definition for docs and tooling (script or
  build step committed under `docs/schemas/epsylon.manifest.schema.json` once
  the shape stabilises).
- Commands fail fast on invalid manifests with actionable errors (human and
  JSON envelope).

### File location and versioning

- Filename: **`epsylon.yaml`** at the **root** of the user repository. For a pnpm workspace member, use the app directory ([ADR-0014](./0014-pnpm-workspaces.md)).
- Include a **`schemaVersion`** field in the manifest — a **positive integer**
  independent of the npm package version. Format and v1 fields are normative in
  [ADR-0004](./0004-manifest-v1-and-init.md).
- Breaking manifest changes require a major **package** semver bump and a
  migration note in the changelog.

### Logical sections (initial MVP shape)

The following sections are the intended MVP contract. Exact property names are
implemented with Zod; this ADR fixes responsibilities only:

| Section | Producer | Consumers |
| --- | --- | --- |
| `project` | `init` | All commands |
| `stack` (Next.js version, package manager) | `init` | `plan`, `check` |
| `database` (Postgres usage, connection hints) | `init` | `plan`, `check` |
| `vercel` (cron, edge, image opt, vendor packages, redirects) | `init` | `plan`, `MIGRATION.md` |
| `compliance` (declared EU region, backup destination, etc.) | `init` + user edits | `check` |
| `target` (Coolify instance metadata, non-secret) | User / `init` hints | `deploy` |

Secrets **never** appear in `epsylon.yaml`. They are referenced by name only
and supplied via Coolify or environment at deploy time.

### `init` semantics (`init`)

Normative behaviour is defined in [ADR-0004](./0004-manifest-v1-and-init.md):

- Detectors contribute **fragments** merged in memory **only on first write**.
- If `epsylon.yaml` already exists, **`init` refuses** (exit `1`) unless
  **`--force`**, which replaces the entire file with a fresh detection run.
- **No partial merge** on re-init in MVP.

## Consequences

- Zod adds a runtime dependency; acceptable for a Node-distributed CLI.
- JSON Schema export may need `zod-to-json-schema` or equivalent dev dependency.
- Example repos under `test/fixtures/<scenario>/` only (ADR-0004) become contract
  tests alongside Zod.