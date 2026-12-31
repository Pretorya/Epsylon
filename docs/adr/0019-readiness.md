# ADR-0019 Local deployment readiness

**Status** Accepted for #273

## Context

A repository can pass static diagnostics while its image fails to build or
its server exits on startup. Running a build inside `doctor` would execute
project code and require a daemon. Existing scripts rely on the v1 envelope,
the ordered `data.checks` array and the exit code.

## Decision

Keep `doctor` read-only. Add `data.readiness` with a local status, the next
action and six groups. Each group links diagnostics by zero-based `checkIndex`
or adds a finding with a fixed message for plan, build or smoke evidence.
The first blocker takes priority. A warning, stale result or unknown check
keeps the assessment partial. Only errors in the original checks set exit 1.

Accept an explicit `--build-result` from [the local build](0018-local-build.md).
No automatic state file is written. Validate the JSON envelope, run stage,
image identity, cleanup outcome and probe expectations. Never print supplied
messages or arbitrary fields. Missing evidence cannot confirm a build or
startup. Build logs can explain a failure and cannot establish success.

The build JSON adds `data.contextStamp`, a digest of checkout location, selected
member and sorted file metadata before the build. Include workspace siblings
and generated files. Skip the root `.git`, `node_modules`, `.next` and `.turbo`.
Do not follow symlinks. Stop after 50,000 entries or an unreadable path and
return a null stamp without changing the build outcome.

## Consequences

The stamp is a local freshness hint. It cannot authenticate evidence, verify
file contents, track shell or external inputs, or prove that a remote
deployment is healthy. A metadata-only edit can require a new result.
Recheck after changing credentials, dependencies or the build environment.
[Technical compliance rules](0005-compliance-check-contract.md) remain separate.
