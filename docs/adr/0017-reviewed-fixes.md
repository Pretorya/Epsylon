# ADR-0017: Preview and apply a reviewed fix

| | |
| --- | --- |
| **Status** | Accepted |
| **Date** | 2026-12-30 |
| **Amends** | [ADR-0016](./0016-next-config-edits.md) |
| **Issues** | #261, #262, #263, #264, #265, #285, #286, #287 |

## Context

Doctor can identify missing standalone output and workspace file tracing.
Operators need to review an edit before changing their application. Next.js
configuration can contain executable code and secrets. Two workspace apps
can have identical source files but require separate approvals.

## Decision

`epsylon fix` uses the same static inspection, insertion rules and masked
unified diff as `init --fix-next`. It never evaluates the app. Select one
Next.js directory with `--cwd` or use the current directory. By default a
proposal can create or replace **one** supported Next.js configuration
file. Both standalone settings form one edit. The inspector selects the
file from fixed names in that directory. The caller cannot supply a patch
or choose a destination. Other commands keep their write boundaries.

A preview only reads local files. Its deterministic ID covers the command
format, resolved app path, package and workspace metadata used for selection,
configuration path, contents or absence, permissions, proposed result and
diff. This ID detects stale edits. The CLI stores no preview or source
backup. The older `init --fix-next` keeps its own IDs,
output format and repeat behavior.

`fix --apply <preview-id>` recomputes the proposal before staging any
bytes. Reject a mismatch, a repeated selection, linked inputs or an
ambiguous proposal. Stage the complete file exclusively in the app
directory, preserve existing permission bits and recheck the inputs before
publication. Create a missing file exclusively or replace an existing one
by rename. Never apply multiple files in a loop. A future multi-file fix
must first specify how to recover from a failed commit.

### Plugin inputs and installation advice

Inspect a plugin input only when the import, call shape and base object
are unambiguous. The [supported forms](../deploy.md#nextjs-standalone-output)
cover BotID and Fumadocs MDX. Only edit the literal itself. Plugin behavior
remains a runtime check.

A `fix` preview also reports offline install evidence in `data.toolchain`
and `data.installWarnings`. This advice is independent of the Next.js edit.
A lockfile refresh always requires separate manual review and verification
in a clean install. It has a separate approval from any other fix.

### Standalone npm repair

`fix --lockfile` is offline. Only `--resolve --allow-network` can propose
an edit. Limit it to a confirmed stale public npm v2 or v3 lock at an
unambiguous standalone root. Pass the manifest and lock over stdin to
a local disposable container with scripts disabled. The operator supplies
a trusted image with the selected tools. Reject unexpected files or edits.
Show changed package entries, including nested and optional packages.
Refuse credentials, linked inputs and private sources before review.

With `--apply ID --allow-network`, reproduce the exact candidate and npm
version. Bind the ID to inputs, mode, app path and image selection. Verify
with a separate clean `npm ci --ignore-scripts` before the final recheck
and rename. Report `npmVersion` and `verified` with the proposal. Failures
use `FIX_NETWORK_REQUIRED`, `FIX_NPM_IMAGE`, `FIX_RESOLUTION_FAILED` or
`FIX_INSTALL_FAILED` in addition to the general approval errors below.

### Migration hook approval

For unconditional hooks, `fix --migrations` selects the app's `package.json` after `init`.
The saved managed Postgres job must already select the matching tool
under [ADR-0013](./0013-database-migrations-and-build-secrets.md).
The operator reviews the old and new values of each affected script,
the job, retained operations and SQL location. This field-level diff omits
other JSON properties even on a compact line. The ID also covers the saved
manifest, ORM inputs, history and original package permissions.

Only split a single serial operation. Leave delegated scripts intact and
reject ambiguous calls, mixed jobs, missing history and custom or disabled
job choices. Recheck the proposed scripts with the migration guard before
offering an ID. A custom Prisma client generated outside `node_modules`
needs generation in the builder. Keep the existing deployment gate and
require a fresh plan. Never execute scripts or rewrite SQL during review.

On the [benchmark pins](../../scripts/benchmark/apps.json), `plan` refused
all five risky chains before review. Spliit moved Prisma generation into
the build and retained 28 migrations for the Prisma job. The ixartz build
kept `run-s build:next` with its Drizzle journal and one migration. Both
returned `unchanged` on a second preview and generated the expected job.
The ixartz lockfile still needs independent review. Chatbot and Umami
remained blocked on conditional wrappers, and BoxyHQ on `db push`.

The Compose test applies the reviewed Prisma split before running the
job twice on Postgres. An invalid third migration leaves the same web
container answering health checks. Simulated host tests verify the web
deployment is never requested after the job fails.

### Explicit build access and conditional jobs

`fix --build-inputs` reports the source evidence, observed phase and delivery
of each input in `data.environmentInputs`. Only a required build or shared
observation can support `fix --build-input NAME`. Require independent
selection and approval. Leave opt-outs, public names, runtime-only reads
and uncertain evidence alone. Bind each ID to the selected application,
its scanned build dependencies, the manifest and the exact proposed edit.
Insert a single setting or private declaration and compare the parsed result
with the intended manifest. Never use a value from the shell in a preview.

For the [reviewed conditional Drizzle pattern](../spikes/reviewed-fixes-0.9.md),
compare the complete syntax tree, including exit codes. Keep the original
wrapper and working directory. Check for the installed tools, managed
`POSTGRES_URL`, ordered journal and matching SQL. Show both changes before
approval. When the job is absent, insert its fixed argument list into the
manifest first. Only a new preview against the exact saved job can remove
the build invocation. Interruption after the first edit leaves the migration
guard active. Restore the added setting to undo that step. Require a nonempty
managed URL in Compose so a successful skip cannot authorize rollout.
Unknown programs and the Umami checks stay manual.

### Output

Use the [version 1 envelope](./0003-json-output-contract.md) with
`command: "fix"`. On success, `data` includes the absolute `app` directory,
app-relative `file`, `reason`, `next` and `action`.

| Action | Meaning |
| --- | --- |
| `preview` | Review `diff` and `previewId` before applying. |
| `applied` | The reviewed change was written. Includes the same diff and ID. |
| `manual` | Static inspection cannot propose a safe edit. Follow the guidance. |
| `unchanged` | Existing settings match or no migration hook was detected in the selected mode. |

The last two actions never carry an ID. Invalid inputs, stale approvals
and write failures exit 1 with `FIX_INPUT_INVALID`, `FIX_PREVIEW_MISMATCH`
or `FIX_APPLY_FAILED`. Errors omit source, raw exceptions and supplied IDs.

## Consequences

The final check and rename cannot lock out other writers. Pause concurrent
edits before applying. After interruption inspect the working tree and
review a new preview. To undo a migration split, restore the reviewed
script values. For Next.js, remove only the inserted lines and import,
or remove a newly created file after confirming it contains no later edits.
See the [operator guide](../deploy.md#nextjs-standalone-output).

## Amendment for Umami build inputs (#314)

The reviewed [Umami build](../spikes/umami-inputs-0.9.1.md) admits two
exceptions to the required-input rule. Its default environment check
requires a database URL unless an override is set. Its GeoLite downloader
accepts an optional flag. Keep the original conditional and optional
observations in the report. Require the exact command sequence, both
reviewed input scripts and independent approval of each private mount.
The migration review remains separate. Never propose SKIP_DB_CHECK or
SKIP_DB_MIGRATION as build inputs. Leave local database restrictions,
runtime delivery and network access unchanged.
