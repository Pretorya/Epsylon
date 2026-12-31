# ADR-0018 Local image and isolated smoke test

**Status** Accepted for #271 and #272

## Context

A generated plan may fail at install, compilation, migration or startup.
The two hosts resolve Compose paths differently. Reusing the host stack
locally could also attach a shared network or inherit production settings.

## Decision

Use the local Docker CLI with BuildKit. Verify all generated Docker files
against the current manifest and resolve the context from actual workspace
membership. A plain build keeps the runner tag. Pass selected public arguments
and secret mounts by name as in [ADR-0013](0013-database-migrations-and-build-secrets.md).
Only report fixed diagnostics derived from bounded output.

Smoke runs the same runner by image ID. Give each run unique tags, names and
ownership labels. Without PostgreSQL use the container's loopback interface
alone. With PostgreSQL create an isolated internal bridge and a fresh database
in memory. Supply only generated URLs and the run ID to the reviewed migrator
stage. Wait for a zero exit before starting the runner. Probe HTTP inside it
using the remote probe's path and status rules. Never publish ports.

Register each resource before issuing a creation command. On cancellation,
timeout or failure, use independent bounded Docker calls to find owned resources
and remove them in reverse order. Report incomplete cleanup alongside any
primary failure. Leave shared Docker caches and base images alone.

## Consequences

The operator must trust the project's build scripts and review the local
context. A secret mount cannot prevent code from embedding values in outputs.
The smoke network isolates the running services. Builds still need access
to registries. No external database, production import, TLS, DNS, proxy or
data correctness check is part of this test. A forced process kill or loss
of Docker may require manual cleanup.
