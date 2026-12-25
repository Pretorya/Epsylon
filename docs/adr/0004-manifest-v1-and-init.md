# ADR-0004: Manifest schema v1 and `init` behaviour

| | |
| --- | --- |
| **Status** | Accepted |
| **Date** | 2026-12-02 |
| **Depends on** | [ADR-0002](./0002-manifest-and-epsylon-yaml.md) |
| **See also** | [ADR-0005](./0005-compliance-check-contract.md), [ADR-0006](./0006-deploy-packaging-and-governance.md) |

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
| `epsylon init --update` | Merge fresh detection into the existing file ([ADR-0010](./0010-init-update-manifest-merge.md)) | `0` or `1` |
| Repo is not Next.js (MVP scope) | Do not write; `UNSUPPORTED_STACK` | `1` |

Detectors do **not** perform partial merges on re-init in MVP; user edits are
protected by the default refuse behaviour. Unsupported stacks: [ADR-0006](./0006-deploy-packaging-and-governance.md).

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
  root: .               # app path from the build context, e.g. apps/web (ADR-0014)
stack:
  framework: nextjs     # fixed enum in v1
  nextVersion: string | null
  packageManager: npm | pnpm | yarn | bun | unknown
  packageManagerVersion: string   # optional, added in 0.6 (#193)
  nodeVersion: string             # optional, added in 0.6 (#193)
  installFiles: string[]          # optional, added in 0.6 (#193)
database:
  prismaAccelerate: boolean      # optional, added in 0.6 (#195)
  postgres:
    detected: boolean
    hints:
      envVarNames: string[]   # e.g. DATABASE_URL, POSTGRES_URL
environment:
  vercelVariables: string[]      # optional, added in 0.6 (#194)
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
  encryption:                 # optional block, added by ADR-0008
    atRest: provider | host | application | none | null
vercel:
  projectDetected: boolean
  crons:
    - path: string
      schedule: string
  edge:
    edgeRoutes: string[]      # repo-relative file paths using edge runtime
    middleware: boolean       # middleware or proxy
    middlewareFiles?: string[] # paths detected since 0.6 (#189)
  images:
    usesNextImage: boolean
  cache:
    isrSignals: string[]     # file paths or config keys where revalidate detected
    unstableCache: boolean
  vendorServices:
    - package: string         # e.g. @vercel/kv
      impact: blocking | advisory   # blocking = hard migration stop; advisory = runbook only
  routing:
    redirects: object[]       # verbatim JSON-shaped entries from vercel.json
    headers: object[]
    rewrites: object[]        # optional, added in 0.3 (#110); absent in older manifests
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
- With several lockfiles, `package.json#packageManager` chooses between them;
  without it, the order is pnpm, npm, Yarn, Bun. `init` warns and names the one
  it uses.

**Versions of the image** (added in 0.6, #193)

The image has to install with the tools the project uses. In the
[trial on ten public apps](../spikes/public-apps-0.5.md), six failed at the
install because of the package manager version, its configuration file or a
second lockfile. The three fields are optional and `schemaVersion` stays 1. Each
one is written only when the repository calls for it.

- `stack.packageManagerVersion` is a major such as `"10"`, which takes its latest
  release at each build, or an exact version. It comes from `packageManager`,
  then from `engines`, then, for pnpm, from `lockfileVersion`:

  | `lockfileVersion` | 5.x | 6.x | 7.x | 9.0 |
  | --- | --- | --- | --- | --- |
  | pnpm | 7 | 8 | 9 | 10 |

  9.0 is also the format of pnpm 9, 11 and 12. 10 is the choice of Vercel for
  recent projects, and pnpm 11 and later stop on build scripts that the project
  has not approved. npm uses the version bundled with Node.js unless the
  project specifies a version in `packageManager` or restricts it in `engines.npm`.
- `stack.nodeVersion` is written only when `engines.node` rules out Node.js 22,
  the default, and asks for a later one.
- `stack.installFiles` lists `.npmrc`, `patches` and, for pnpm,
  `pnpm-workspace.yaml` when they exist. A file that git ignores is left out: the
  host builds from a clone, which does not have it. The user can add a path, for
  example a file that a `postinstall` script reads.
- When `postinstall` invokes `prisma generate` (#184), the same list includes
  the schema at `prisma/schema.prisma` or `schema.prisma` and any root
  `prisma.config.*` JavaScript or TypeScript file. The install runs the project's
  script in the dependency stage. The builder receives the generated client in
  `node_modules`. Detection never evaluates scripts or Prisma configuration.
- `plan` installs pnpm with `npm install -g pnpm@<version>` in both stages that
  need it. It does not write `packageManager` in `package.json`, because pnpm 12
  then finds its lockfile out of date, and it does not rely on Corepack, which
  Node.js no longer ships from version 25 on.
- Without `packageManagerVersion`, a pnpm or Yarn image is the one of 0.5, and a
  Bun image uses the latest Bun 1, which reads the older lockfiles.

**`environment.variables`**

- Inventory is **names only** with `required` and `secret` metadata (ADR-0002).
- Detection sources: `.env.example`, `.env.local.example`, and static scan of
  `process.env.<NAME>` / `import.meta.env` patterns where feasible without
  executing code.
- No `sources` array in v1 (simpler contract); detector notes may appear in
  `init` warnings.

**Application settings and connection names (0.6, #194 and #195)**

- An application read makes a name required. A name from an example alone
  stays optional. Test suites, scripts and tool configuration do not make a
  name required. A name found only there is omitted unless also declared.
  Detection does not infer optionality from validation schemas.
- Platform and runtime names such as `CI`, `PORT`, `NODE_ENV`, `HOSTNAME`,
  `NEXT_RUNTIME` and `VERCEL_*` stay out of the application settings.
  `environment.vercelVariables` records the Vercel names read in source
  so that `MIGRATION.md` can list the reads to replace.
- Proxy variables, `TZ` and `LANG` default to optional. Only an explicit
  `--env-file` can supply them to `deploy`. Other required application
  variables still stop deployment when absent.
- Compose uses bare keys for optional variables and build arguments.
  An unresolved optional variable is absent from the container. A value
  already configured on the host stays in place on subsequent deploys.
- The database detector recognises direct URL aliases from application
  reads, examples, Prisma datasource fields and the root Prisma config
  (ADR-0011). `database.prismaAccelerate` records the extension or its use.
  `init` warns and the runbook explains how to restore a direct client.
- Both new fields are optional. Older manifests remain valid. Run
  `init --update` and regenerate the plan to use the new detection.

**`compliance`**

- **`compliance.hosting.region` is required as a key** after `init`; value may be
  `null` until the user sets an EU country code.
- `backup`, `logging`, and `encryption` ([ADR-0008](./0008-encryption-at-rest-manifest-field.md)) are optional blocks; when absent or null, related
  `check` rules are **`unverifiable`**, not automatic failures (see ADR-0005).
- `plan` and `plan`-only workflows do not require `region` to be non-null.

**`vercel`** (full cadrage table)

All of the following are represented structurally in v1, not only in the runbook:

| Cadrage topic | Manifest field |
| --- | --- |
| Env vars | `environment.variables` |
| Crons | `vercel.crons` |
| Edge / middleware | `vercel.edge` including [Next.js 16 proxy](https://nextjs.org/docs/app/guides/upgrading/version-16#middleware-to-proxy) files |
| `next/image` | `vercel.images.usesNextImage` |
| ISR / `unstable_cache` | `vercel.cache` |
| `@vercel/*` packages | `vercel.vendorServices` |
| Redirects / headers / rewrites | `vercel.routing` |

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

### Programmatic Vercel configuration (#190)

[vercel.ts](https://vercel.com/docs/project-configuration/vercel-ts) can run
arbitrary code to compute configuration. `init` detects the file and treats
it as a Vercel signal. It never imports, executes or attempts to interpret
the configuration. Ordinary text scanning for source hints still applies.
Only `vercel.json` supplies cron and routing entries on a fresh scan.
There is no code execution option.

Both `init` and `init --update` warn on stderr or in `data.warnings` in
JSON mode. Check crons, redirects, headers and rewrites manually in
`epsylon.yaml`. While `vercel.ts` exists, updates preserve those four lists
even if a stale `vercel.json` remains. An explicit `--force` replaces the
manifest as usual.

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
- Map `impact: blocking` vendor packages to prominent `MIGRATION.md` sections.
