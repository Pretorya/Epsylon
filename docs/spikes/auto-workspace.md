# Isolated local build workspace

Issues #293–#295 implement the experimental local [`build --auto`](../deploy.md#experimental-automatic-build).
The command supplies an app directory, an abort signal and declared inputs.
The automatic path keeps the deployment workflow independent.

## Source boundary

Use the current files on disk, including edits and new files outside the
Git index. Resolve a pnpm member using [ADR-0014](../adr/0014-pnpm-workspaces.md)
and copy its whole workspace, including sibling packages and root lockfile.
Otherwise copy the application. Keep its relative location in the new context.

- Apply nested `.gitignore` rules from the context root down to all entries,
  even tracked files. A nearer matching rule takes precedence. A pruned
  directory stays pruned. Git metadata, global rules and the index are
  never needed. Docker still applies the root `.dockerignore`. Refuse a
  linked or ignored root `.dockerignore` to avoid losing its protections.
- Always omit VCS metadata, dependencies, caches, common output directories
  and old `.epsylon` plans. Exclude dotenv files, package registry settings,
  known credential directories and key files at every level. The exact
  list lives in [auto-workspace.ts](../../src/local/auto-workspace.ts).
  This is a filename policy. Keep secrets out of ordinary source files and
  exclude other private paths with `.gitignore` before using this prototype.
- Preserve regular file bytes and permission bits, directories and relative
  symlinks to included files or directories. Reject absolute, escaping,
  dangling, chained and ancestor links, hard-linked files and special files.
  Never follow a source link to copy its contents.

## Lifecycle

Create a private temporary directory outside the context. Hash the selected
paths, modes, file contents and link targets while copying. Regenerate the
plan inside the copy. After the migration guard passes, use the static
`fix` transformation for standalone output only. Match the exact path,
permissions, bytes and masked diff and recheck the preview ID before
writing. Keep compatible output unchanged. Refuse other settings, hidden
configs, unrecognized wrappers and executable expressions outside the
supported forms. Run normal plan validation and the local Docker runner from [ADR-0018](../adr/0018-local-build.md). The build uses the
existing manifest permissions. No extra proxy, lock repair, database or
runtime probe is enabled. Build scripts still require the operator's trust.

On success, failure or cancellation, remove the owned temporary directory
and repeat the source scan. An unreadable or changed tree invalidates the
result. Never restore files over concurrent edits. The comparison covers
the selected source boundary at both scans. It cannot detect edits reverted
between scans. Keep the runner tag only on success. Report leftover temporary
directory names and Docker resources alongside failures. An interrupted
process that cannot run cleanup may leave resources for manual inspection.

## Pinned checks for #294 and #295

On the [0.9 pins](../../scripts/benchmark/apps.json), run `init` on fresh
archives and invoke the built CLI with `build --auto --json`. Stripe Starter
(`c6df229ae73c`) refused the missing public Google client ID before Docker.
With the two standard synthetic public arguments, the CLI updated just
`next.config.ts` inside the Fumadocs reducer, retained a local runner and
reported an unchanged original and complete cleanup. The test harness
routed the Docker build through the benchmark's internal BuildKit network,
dependency allowlist and base-image mirror. The loaded image ID matched
Docker inspection. An independent GET of `/` inside the container with
`--network=none` returned 200. No database was started. The harness removed
the runner and builder after verification.

BoxyHQ (`abc9b686823c`) and Chatbot (`a8989b522fa3`) both exited 1 at the
plan stage for their schema push and conditional migration respectively.
Neither run applied edits or built an image. All three original trees
matched their pre-build snapshots. These checks are independent of the
historical and assisted scorecards.

Run `pnpm vitest run test/auto-workspace.test.ts test/auto-standalone.test.ts test/build.test.ts`
for filesystem and injected Docker tests.
