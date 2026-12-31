# ADR-0010: `init --update` and manifest merge rules

| | |
| --- | --- |
| **Status** | Accepted |
| **Date** | 2026-12-09 |
| **Depends on** | [ADR-0002](./0002-manifest-and-epsylon-yaml.md), [ADR-0004](./0004-manifest-v1-and-init.md), [ADR-0009](./0009-vercel-crons-as-coolify-scheduled-tasks.md) |
| **Issue** | #135 |

## Context

`init` refuses to touch an existing `epsylon.yaml`, and `init --force` replaces it
from fresh detection (ADR-0004). Neither fits a project that already migrated:

- 0.3 added `vercel.routing.rewrites` and the `CRON_SECRET` variable. The 0.3
  upgrade notes ask users to add them by hand, because `--force` also resets
  `target.coolify.applicationUuid` (the next `deploy` would create a second
  application), `compliance.*` and every edited value.
- The repository changes after the first `init`: new environment variables, a
  new cron, a Next.js upgrade. Today the manifest drifts from the code.

The manifest mixes two kinds of data. Some fields are copies of what is in the
repository (`vercel.json`, `package.json`, the source files). Others exist only
in the manifest, because the user or `deploy` wrote them.

## Decision

### Command

`epsylon init --update` reruns detection and merges the result into the
existing manifest. It never runs without an existing, valid manifest.

| Situation | Result |
| --- | --- |
| `epsylon.yaml` missing | `MANIFEST_MISSING`, exit 1; the message says to run `epsylon init` |
| `epsylon.yaml` invalid | Validation errors as for `plan` (`MANIFEST_INVALID`), exit 1, file untouched |
| Not a Next.js repository any more | `UNSUPPORTED_STACK`, exit 1, file untouched |
| `--update` with `--force` | `INIT_FAILED`, exit 1, file untouched |
| `--dry-run` without `--update` | `INIT_FAILED`, exit 1, file untouched |
| Nothing to change | Exit 0, file untouched, "up to date" |
| Changes | File rewritten, exit 0 |
| Changes with `--dry-run` | Changes printed, file untouched, exit 0 |

`init` on an existing manifest without either flag still refuses with
`MANIFEST_EXISTS`; the message now names `--update` first and `--force` second.

### Who owns each field

**Kept as they are** (owned by the user or by `deploy`):

- `schemaVersion`
- `project.name` remains the user's choice. In pnpm workspaces, detection
  refreshes `project.root` to locate the app inside the clone ([ADR-0014](./0014-pnpm-workspaces.md)).
- `compliance.*`, with one exception: when detection asks for
  `compliance.objectStorage` (`@vercel/blob`, #142) and the manifest has no such
  block, it is added with `region: null`. An existing block is never changed.
- `target.*`

**Detected scalars** are replaced by the new detection, with one exception: a
detector that finds nothing (`stack.nextVersion: null`,
`stack.packageManager: unknown`) never erases a value. `init` asks the user to
fill those in, so the existing value is theirs.

This covers `stack.framework`, `stack.nextVersion`, `stack.packageManager`,
`database.postgres.detected`, `vercel.projectDetected`,
`vercel.edge.middleware`, `vercel.images.usesNextImage` and
`vercel.cache.unstableCache`.

Since 0.6 (#187), `database.postgres.detected: false` survives a refresh
when the same `DATABASE_URL` is still the only hint. Stronger evidence
that switches Postgres on triggers a warning explaining how to opt out.
Literal Prisma providers and Drizzle dialects take priority over drivers.
MySQL or SQLite evidence disables managed Postgres. If a migration command
is already configured, the update stops with instructions so the operator
can review the command before disabling it. The optional
`database.postgres.major` is always user-owned (ADR-0011).

**The versions of the image** (`stack.packageManagerVersion` and
`stack.nodeVersion`, added in 0.6, #193) are detected, but the user may choose
another one, and the repository often allows several. An existing version is:

- kept while the repository allows it: it equals `packageManager`, or is in the
  `engines` range, or, with neither, is a pnpm that can read the lockfile;
- replaced by the new detection otherwise;
- removed or replaced when `stack.packageManager` changes, since it belonged to
  the other tool.

**`stack.installFiles`** (0.6, #193) gains the files that detection finds. An
entry stays as long as its path is in the repository, so a path the user added is
kept, and one that is gone is removed: the image could not copy it.

**`environment.variables` is merged by `name`.** The user adds names that the
scan cannot find and edits `required` and `secret`, so:

- an existing application variable keeps its `required` and `secret` flags.
  The runtime and platform names reserved by ADR-0004 are removed and
  reported on update (#194);
- a newly detected name is added with the detected flags (this is how
  `CRON_SECRET` reaches a 0.2 manifest);
- a name that detection no longer finds is **kept** and reported as not
  detected. Removing it is the user's call: it may be read by code the scan
  does not see, or set only in Coolify.

`init` sorts names. An update sorts the list when membership changes and
otherwise preserves the saved order to avoid unreported rewrites. The optional
`database.prismaAccelerate` flag follows detection and disappears when
the application no longer uses the extension.

**Mirror lists follow their source.** These lists are copies of a file the
user edits elsewhere, so the repository wins:

| Manifest | Source | Item key in the report |
| --- | --- | --- |
| `vercel.crons` | `vercel.json` | `path` |
| `vercel.routing.redirects`, `headers`, `rewrites` | `vercel.json` | `source` |
| `vercel.vendorServices` | `package.json` | `package` |
| `vercel.edge.edgeRoutes`, `vercel.edge.middlewareFiles`, `vercel.cache.isrSignals` | source files | the file path |
| `database.postgres.hints.envVarNames` | source files, `.env*` examples | the name |
| `environment.vercelVariables` | Vercel platform names read in source | the name |

An item gone from its source is removed and reported. Keeping it would be
wrong: a cron removed from `vercel.json` must lose its Coolify task on the next
`deploy` (ADR-0009). An item whose content changed (a new cron schedule, an
edited redirect) is reported as changed.

`vercel.routing.rewrites` missing from a 0.1 or 0.2 manifest and an empty
detected list are the same thing: the field is added only when there is
something to put in it, so a manifest without rewrites stays readable by
Epsylon 0.2.

### `vercel.json` gone or unreadable

The same preservation rule applies whenever `vercel.ts` exists, even alongside
valid JSON. See [ADR-0004](./0004-manifest-v1-and-init.md) for the warning and
the decision to avoid executing project code.

After the cutover, a user may delete `vercel.json`. Read literally, the mirror
rule would then empty `vercel.crons`, and the next `deploy` would delete every
cron task. So when `vercel.json` is missing or is not a valid JSON object,
`--update` keeps `vercel.crons` and `vercel.routing.*` as they are, and warns
once that they were not checked. Removing crons then takes an explicit edit
of `epsylon.yaml`.

### Writing the file

The update is applied to the parsed YAML document, field by field, and only
for fields whose value changed. Comments and key order on the other fields
stay as they were. Inside a replaced list, comments may be lost. Before
writing, the new text is parsed and validated, and it must equal the merged
manifest; otherwise nothing is written and the command fails with
`INIT_FAILED`.

### Output

The human output prints one line per change and a warning per kept item:

```text
Updated epsylon.yaml
  + /environment/variables CRON_SECRET
  ~ /stack/nextVersion 15.1.0 -> 15.2.0
  ~ /vercel/crons /api/report
  - /vercel/routing/redirects /old-blog/:slug
warning: /environment/variables LEGACY_TOKEN is no longer detected; kept in epsylon.yaml.
```

With `--dry-run` the first line is `Would update epsylon.yaml`; with nothing
to change it is `epsylon.yaml is up to date`.

`--json` returns, in `data`:

| Field | Content |
| --- | --- |
| `manifestPath` | As for `init` |
| `updated` | `true` when the file was written |
| `dryRun` | `true` with `--dry-run` |
| `changes` | `{ path, action, item?, from?, to? }`, `action` is `added`, `removed` or `changed`; `item` names a list entry, `from`/`to` hold a replaced scalar |
| `kept` | `{ path, item }` for variables no longer detected |
| `warnings` | Detection warnings and the `vercel.json` warning, when any |

Values of secret variables never appear: the manifest has none.

## Consequences

- A 0.1 to 0.3 manifest gains the newer fields without losing its application
  or its compliance declarations, so upgrade notes no longer need hand edits.
- `--dry-run` makes the command safe to run in CI to spot drift between the
  repository and the manifest.
- Variables that the code no longer uses pile up until the user removes them;
  the warning says so each time.
- Hand edits to mirror lists (an edited cron in `epsylon.yaml`, not in
  `vercel.json`) are overwritten. The source file is where to change them.
- A later schema change adds its fields to one of the groups above in its own
  ADR.
- #136 implements this ADR.
