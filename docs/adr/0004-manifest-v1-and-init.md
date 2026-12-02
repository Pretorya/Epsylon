# ADR-0004: Manifest schema v1 and `init` behaviour

| | |
| --- | --- |
| **Status** | Accepted |
| **Date** | 2026-12-02 |
| **Depends on** | [ADR-0002](./0002-manifest-and-epsylon-yaml.md) |
| **Defers** | Compliance **report** semantics → planned ADR-0005 (choices recorded in §Deferred) |

## Context

ADR-0002 defines manifest technology and section responsibilities but not field
names, detector output shape, or `init` edge cases. Implementation of `init` and
Zod schema is blocked until v1 is specified.

Product cadrage lists Vercel-specific signals that must land in the manifest and
later in `MIGRATION.md`. We also need a fixture strategy that stays internal to
the Epsylon repo.

## Decision

### Manifest `schemaVersion` (file)

- Top-level **`schemaVersion: 1`** — a **positive integer**, independent of the
  npm package version and of the CLI JSON envelope `schemaVersion`.
- Increment only when a released Epsylon version can no longer read older manifests
  without migration; pair with a **major** npm bump (per ADR-0002).
- v1 is frozen until post-MVP review; all fields below are normative for `schemaVersion: 1`.

### `init` lifecycle

| Case | Behaviour | Exit |
| --- | --- | --- |
| No `epsylon.yaml` | Run detectors, validate, write file | `0` / JSON success |
| `epsylon.yaml` already exists | **Refuse**; print path and hint to use `--force` | `1` / JSON error |
| `epsylon init --force` | Replace file entirely from fresh detection (no merge) | `0` or `1` |

Detectors do **not** perform partial merges on re-init in MVP; user edits are
protected by the default refuse behaviour.

**Flags (MVP):**

- `--force` — overwrite existing manifest.
- `--cwd <path>` — analyse another directory (default: process.cwd()).
- `--json` — envelope per ADR-0003; `data` includes `manifestPath` and optional
  `warnings[]` (non-fatal detection gaps).

### Repository fixtures

- Golden user repos live under **`test/fixtures/<scenario>/`** only (not published
  `examples/`). CI runs `init` (and later `plan`) against these trees.
- Initial scenarios to add with schema implementation (names indicative):
  - `next-postgres-vercel-minimal`
  - `next-edge-middleware`
  - `next-vercel-kv-blocking`

### Top-level document shape (v1)

```yaml
schemaVersion: 1
project:
  name: string          # package.json name when present
  root: .               # relative path analysed
stack:
  framework: nextjs     # fixed enum in v1
  nextVersion: string | null
  packageManager: npm | pnpm | yarn | bun | unknown
database:
  postgres:
    detected: boolean
    hints:
      envVarNames: string[]   # e.g. DATABASE_URL, POSTGRES_URL
environment:
  variables:
    - name: string
      required: boolean       # default false
      secret: boolean         # default true if name matches heuristic, else false
      # values MUST NOT appear
compliance:
  hosting:
    region: string | null     # ISO 3166-1 alpha-2; EU country; null until user sets
  backup:                     # optional block
    destinationRegion: string | null
  logging:
    retentionDays: number | null
vercel:
  projectDetected: boolean
  crons:
    - path: string
      schedule: string
  edge:
    edgeRoutes: string[]      # repo-relative file paths using edge runtime
    middleware: boolean
  images:
    usesNextImage: boolean
  cache:
    isrSignals: string[]     # file paths or config keys where revalidate detected
    unstableCache: boolean
  vendorServices:
    - package: string         # e.g. @vercel/kv
      blocking: boolean       # true for kv/blob/postgres analytics per cadrage
  routing:
    redirects: object[]       # verbatim JSON-shaped entries from vercel.json
    headers: object[]
target:
  coolify:
    apiUrl: string | null       # no secrets
    teamSlug: string | null
    applicationUuid: string | null
```

#### Section rules

**`project` / `stack` / `database`**

- Populated by detectors from `package.json`, lockfiles, `next.config.*`, and
  dependency scan.
- `stack.framework` is always `nextjs` in v1; other frameworks are out of scope.

**`environment.variables`**

- Inventory is **names only** with `required` and `secret` metadata (ADR-0002).
- Detection sources: `.env.example`, `.env.local.example`, and static scan of
  `process.env.<NAME>` / `import.meta.env` patterns where feasible without
  executing code.
- No `sources` array in v1 (simpler contract); detector notes may appear in
  `init` warnings.

**`compliance`**

- **`compliance.hosting.region` is required as a key** after `init`; value may be
  `null` until the user sets an EU country code.
- `backup` and `logging` are optional blocks; when absent or null, related
  `check` rules are **`unverifiable`**, not automatic failures (see ADR-0005).
- `plan` and `plan`-only workflows do not require `region` to be non-null.

**`vercel`** (full cadrage table)

All of the following are represented structurally in v1, not only in the runbook:

| Cadrage topic | Manifest field |
| --- | --- |
| Env vars | `environment.variables` |
| Crons | `vercel.crons` |
| Edge / middleware | `vercel.edge` |
| `next/image` | `vercel.images.usesNextImage` |
| ISR / `unstable_cache` | `vercel.cache` |
| `@vercel/*` packages | `vercel.vendorServices` |
| Redirects / headers | `vercel.routing` |

When `vercel.json` is missing but Vercel is implied (e.g. `@vercel/*` deps),
`projectDetected` may still be `true` with empty arrays.

**`target.coolify`**

- Non-secret deploy hints only; tokens and API keys stay in env / Coolify UI.
- May be entirely null fields after first `init`; user or `deploy` fills before push.

### Zod implementation notes

- Single module `src/manifest/schema.ts` exports `manifestV1Schema` and typed
  `ManifestV1`.
- Parse failures use JSON error code `MANIFEST_INVALID` with Zod path in `path`.
- JSON Schema export (ADR-0002) targets this exact shape once implemented.

### `init` success criteria (v1)

For a fixture matching `test/fixtures/next-postgres-vercel-minimal/`:

- Writes valid `epsylon.yaml` with `schemaVersion: 1`.
- Correct `stack.nextVersion` and package manager.
- `database.postgres.detected: true` when appropriate.
- Populates `vercel.*` arrays/objects when inputs exist (no silent omission of
  known crons or vendor packages).
- Second `init` without `--force` exits non-zero and leaves the file unchanged.

## Deferred to ADR-0005 (`check`)

The following were decided in the same workshop but **out of scope** for this
ADR; they govern `check` only and will be recorded in ADR-0005:

| Topic | Choice |
| --- | --- |
| Per-rule outcomes | `pass` \| `fail` \| `unverifiable` \| `not_applicable` + severity in bundled YAML |
| Global status / exit | `error` if any rule **fails** with severity `error`; `partial` if only warnings fail; else `success` |
| Human output | Terminal table only at MVP (no `COMPLIANCE.md` file) |

Manifest v1 includes the fields those rules read (`compliance`, generated files
paths in later ADRs); it does not define evaluators.

## Consequences

**Positive**

- Implementers can land Zod + `init` without waiting for `check` report design.
- Full `vercel` structure keeps `plan` / runbook generation deterministic.
- Refuse-by-default protects hand-edited manifests.

**Negative**

- Larger manifest than a “flags only” design; reviewers see more YAML.
- `region: null` allows `init` success while `check` stays weak until the user
  declares hosting — intentional.
- No public `examples/` until a later docs pass; fixtures stay test-only.

**Follow-ups**

- Implement `manifestV1Schema` and wire `init --force` refusal.
- Add the three `test/fixtures/*` trees when detectors exist.
- Author [ADR-0005](./0005-compliance-check-contract.md) for rules and reporting.