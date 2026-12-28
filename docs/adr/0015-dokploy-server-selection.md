# ADR-0015: Select an existing Dokploy deployment server

| | |
| --- | --- |
| **Status** | Accepted after the 2026-12-27 rehearsal |
| **Date** | 2026-12-26 |
| **Amends** | [ADR-0012](0012-dokploy-as-a-second-host.md), [ADR-0013](0013-database-migrations-and-build-secrets.md) |
| **Evidence** | [Remote placement spike](../spikes/dokploy-remote-servers.md), [0.7 deployment matrix](../dogfood/0.7-runbook.md#live-deployment-matrix) |
| **Issues** | #175, #212 through #216, #222 |

## Context

The API endpoint, the machine running the application and the machine building
an image may differ. Dokploy can reject a missing or unknown server with the
same HTTP status as an invalid key. A successful create only records a server
ID. It says nothing about reachability.

## Decision

### Selection and compatibility

Keep schema version 1. Add an optional nullable `target.dokploy.serverId`
using the existing Dokploy ID syntax. Quote string IDs in YAML. Epsylon
0.7 reads this field. Omit it in manifests that must still work with 0.6.

- An explicit ID selects exactly that existing deployment server. No flag,
  environment variable, list order or saved resource may override it.
  `DOKPLOY_ENVIRONMENT_ID` chooses the project environment independently.
- Missing or null means local on a self-hosted instance that allows it.
  Cloud and remote-only instances require an explicit ID, even with one
  visible server. Never infer one or silently fall back to local.
- Keep this field on `init --update`. A fresh local manifest can omit it.
  Coolify and 0.5/0.6 local manifests retain their existing behavior.

### Read before writing

1. Call `settings.isCloud`. On self-hosted instances read
   `settings.getWebServerSettings.remoteServersOnly`. On Cloud skip the
   settings object. Refuse an indeterminate mode before mutations.
2. If a server is selected, call `server.one` and require the exact ID,
   `serverType: deploy` and `serverStatus: active`. Never require listing
   servers for local operation. Do not fetch or expose SSH keys.
3. Resolve the environment and read all saved application, migration and
   database IDs before changing *any* resource. Require matching environment
   and placement on each. Distinguish an explicit local null from a missing
   or malformed API field. Fail closed on missing resources, unknown
   placement, a changed selection or a mismatch. Explain which saved ID to
   inspect. Never move, recreate or adopt a resource to repair a mismatch.
4. Use `DEPLOY_PREREQUISITE` for missing selection or unusable server.
   A lookup 404 calls for checking the ID and visibility. After a successful
   authenticated read, report 401/403 as an access or selection problem
   with the operation and required permission. If ambiguous, recheck with a
   read-only request. A failing authentication check calls for verifying the
   API URL and key. Never echo response bodies or replay a create to diagnose
   it. Handle throttling separately.

### Placement, updates and status

Pass the same `serverId` on both `compose.create` calls (web and migration)
and `postgres.create` for remote deployments. Omit it locally. Verify returned
placement and persist resource IDs before proceeding. Recheck on retries.
Preserve the ADR-0013 migration barrier, the shared private network and the
existing deployment polling rules. Bind schedules to the verified web
Compose service and backups to the verified Postgres ID and configured
destination. Reconcile existing jobs without duplicating them.

`status` reads live placement even if it differs from the manifest.
`--drift` compares expected and observed placement of each managed resource.
Report missing or inaccessible metadata as unverifiable. `--probe` uses the
live web server's `ipAddress` for remote DNS comparison and keeps the public
application hostname for HTTP and TLS. Use the API host only for verified
local placement. A private address, proxy or separate ingress can make DNS
comparison inconclusive. Explain that limit without substituting the API host.

## Consequences and verification

The [0.7 rehearsal](../dogfood/0.7-runbook.md#live-deployment-matrix)
verified Cloud on a dedicated VPS and self-hosted Dokploy over SSH to a
separate Docker daemon. Both passed placement, update, row preservation,
failed migration isolation, DNS, drift, scheduled invocation and backup
restore checks. The self-hosted control plane allowed local deployments
too. The remote-only setting is covered by the fake API.

The CLI now uses the same validated deployment path for all three modes.
The temporary per-mode test override is removed. Keep testing each mode
separately when changing server selection or deployment behavior.

No server provisioning, SSH setup, cluster management, Swarm stacks or
automatic relocation. A user changing machines must plan a separate migration.
