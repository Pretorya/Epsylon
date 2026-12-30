# ADR-0016: Reviewed Next.js configuration edits

| | |
| --- | --- |
| **Status** | Accepted |
| **Amends** | [ADR-0004](0004-manifest-v1-and-init.md), [ADR-0014](0014-pnpm-workspaces.md) |
| **Issues** | #235, #236 |
| **Amended by** | [ADR-0017](./0017-reviewed-fixes.md) |

## Context

The generated image expects standalone output and a predictable server
path. The [0.7 benchmark](../spikes/public-apps-0.7.md) required manual
configuration. A Next.js config is executable application code and can
contain secrets and deliberate choices such as static export.

## Decision

Share a static inspection between read-only `doctor` and an isolated
`init --fix-next` mode. Only that mode may write a Next.js config.
It leaves the manifest, dependencies and generated artifacts alone.
Existing manifest operations and `plan` keep their write boundaries.

Preview an insertion-only edit using a unified diff with unchanged source
masked where necessary. Bind the preview identifier to the selected app,
source and proposed result. Require `--apply <preview-id>` for writes and
recompute the proposal before publishing a complete temporary file in
the same directory. Creation must fail if a file already exists. Replace
regular files by rename and refuse links or ambiguous inputs.

## Consequences

There is no saved patch or backup containing user source. Save local
changes before applying. Manual review remains necessary for dynamic
configuration and concurrent writers should be stopped during an edit.
Benchmark results must distinguish reviewed edits from untouched builds.
See the [operator guide](../deploy.md#nextjs-standalone-output).
