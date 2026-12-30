# ADR-0017: Preview and apply a reviewed fix

| | |
| --- | --- |
| **Status** | Accepted |
| **Date** | 2026-12-30 |
| **Amends** | [ADR-0016](./0016-next-config-edits.md) |
| **Issues** | #261, #262, #263, #264, #265 |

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
in a clean install. It never forms part of the approval.

### Migration hook approval

After `init`, `fix --migrations` selects only the app's `package.json`.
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

### Output

Use the [version 1 envelope](./0003-json-output-contract.md) with
`command: "fix"`. On success, `data` includes the absolute `app` directory,
app-relative `file`, `reason`, `next` and `action`.

| Action | Meaning |
| --- | --- |
| `preview` | Review `diff` and `previewId` before applying. |
| `applied` | The reviewed change was written. Includes the same diff and ID. |
| `manual` | Static inspection cannot propose a safe edit. Follow the guidance. |
| `unchanged` | The standalone settings match or no migration hook was detected in the selected mode. |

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
