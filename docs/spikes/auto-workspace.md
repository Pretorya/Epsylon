# Isolated local build workspace

Issue #293 provides the internal `autoBuild` operation. The caller supplies
an application directory, an abort signal and optionally a Docker runner
and environment. The CLI and deployment commands are unchanged. This step
does not edit Next.js settings or grant build inputs.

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
plan inside the copy and run normal plan validation and the local Docker
runner from [ADR-0018](../adr/0018-local-build.md). The build uses the
existing manifest permissions. No extra proxy, lock repair, database or
runtime probe is enabled. Build scripts still require the operator's trust.

On success, failure or cancellation, remove the owned temporary directory
and repeat the source scan. An unreadable or changed tree invalidates the
result. Never restore files over concurrent edits. The comparison covers
the selected source boundary at both scans. It cannot detect edits reverted
between scans. Keep the runner tag only on success. Report leftover temporary
directory names and Docker resources alongside failures. An interrupted
process that cannot run cleanup may leave resources for manual inspection.

Run `pnpm vitest run test/auto-workspace.test.ts test/build.test.ts`
for filesystem and injected Docker tests.
