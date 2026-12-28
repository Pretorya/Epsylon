# Dokploy API for remote placement

The [0.7 deployment matrix](../dogfood/0.7-runbook.md#live-deployment-matrix)
records the subsequent SSH and Cloud tests and resolves the release
condition below.

| | |
| --- | --- |
| Date | 2026-12-26 |
| Issue | [#212](https://github.com/Pretorya/Epsylon/issues/212), part of #175 |
| Decision | [ADR-0015](../adr/0015-dokploy-server-selection.md) |

## What ran

One disposable Docker 28 DinD container hosted self-managed Dokploy
`v0.31.12`, Postgres 16 and Redis 7. The API was bound to loopback.
A temporary owner created an API key and a project with a default environment.
Calls used `x-api-key` under `/api`. We tested the empty inventory, then
seeded **one synthetic server row** in this isolated control database with
the owner's organization, a documentation address (`192.0.2.212`), type
`deploy` and status `active`. There was no SSH host behind it.
No remote setup, SSH connection, deploy, backup or scheduled run took place.
The container, volumes and temporary credentials were removed.

| REST call | Observed on this instance |
| --- | --- |
| GET `settings.getDokployVersion` | 200, `v0.31.12` |
| GET `settings.isCloud` | 200, bare `false` |
| GET `settings.getWebServerSettings` | 200, `remoteServersOnly: false` |
| GET `settings.isCloud` and `project.all` with an invalid key | 401, no structured `code` on either response |
| GET `server.all` | 200, empty array first, one entry after seeding |
| GET `server.one?serverId=…` | 200 for the fixture with matching `serverId`, `ipAddress`, `serverType` and `serverStatus`. An unknown ID returned 404 `NOT_FOUND` |
| POST `project.create` then GET `project.one?projectId=…` | 200, the project supplied an environment ID |
| POST `compose.create` and `postgres.create` without `serverId` | Both 200 with `serverId: null` |
| Same calls with an unknown ID | Both 401 `UNAUTHORIZED` despite the working key |
| Same calls with the synthetic ID | Both 200 with that ID |
| GET `compose.one?composeId=…` and `postgres.one?postgresId=…` | 200, placement matched each successful create, including local null |

For Compose we sent a name, app name, environment ID, `composeType`
`docker-compose` and `sourceType` `git`. Postgres used the same environment,
its own name and app name, database name, user, random password and
`postgres:16-alpine`. Only `serverId` varied between placement cases.
During the first series the API also returned 429. A fresh test key with
a higher request allowance allowed the complete series. A 429 indicates
throttling and does not justify another create.

Creation and readback establish persistence of placement metadata only.
Even an unreachable machine can appear active. Never log entire responses.
In particular, settings can contain monitoring credentials, Compose returns
the environment and Postgres returns its password.

## What the tagged source and earlier tests establish

| Mode | Mode read | Creation without a selection |
| --- | --- | --- |
| Self-hosted, local allowed | Both flags false, tested above | Local, tested above |
| Self-hosted, remote only | `isCloud` false and `remoteServersOnly` true | 401 `UNAUTHORIZED` by source. The enterprise setting was not toggled |
| Cloud | `isCloud` true. The settings query returns null by source | Missing ID rejected in the [earlier Cloud observation](dokploy-api.md#calls). No new Cloud account tested |

- [Settings](https://github.com/Dokploy/dokploy/blob/v0.31.12/apps/dokploy/server/api/routers/settings.ts#L131-L151)
  returns different fields by role. Although `isCloud` is a public procedure
  in source, the REST entry point checked the key here.
- [Server lookup](https://github.com/Dokploy/dokploy/blob/v0.31.12/apps/dokploy/server/api/routers/server.ts#L221-L243)
  requires server read permission, organization ownership and membership in
  the [accessible set](https://github.com/Dokploy/dokploy/blob/v0.31.12/packages/server/src/services/server.ts#L313-L343).
  A restricted member was not exercised. A server absent from the list may
  simply be hidden. A denied lookup can return `UNAUTHORIZED`.
- [Compose](https://github.com/Dokploy/dokploy/blob/v0.31.12/apps/dokploy/server/api/routers/compose.ts#L98-L145)
  and [Postgres](https://github.com/Dokploy/dokploy/blob/v0.31.12/apps/dokploy/server/api/routers/postgres.ts#L68-L105)
  check project create access, required selection, organization and server
  visibility. A create-time 401 alone cannot distinguish these failures.
  The migration worker is another Compose application under ADR-0013.
- [Scheduled tasks](https://github.com/Dokploy/dokploy/blob/v0.31.12/packages/server/src/utils/schedules/utils.ts#L69-L115)
  resolve the Compose service and run the command via its server.
  [Postgres backups](https://github.com/Dokploy/dokploy/blob/v0.31.12/packages/server/src/utils/backups/postgres.ts#L52-L55)
  and [retention](https://github.com/Dokploy/dokploy/blob/v0.31.12/packages/server/src/utils/backups/utils.ts#L34)
  use the database server. No independent placement choice is needed for either job.

## Conclusion

Proceed with explicit selection and fake API tests. Keep the remote release
gate closed until [the live matrix](https://github.com/Pretorya/Epsylon/issues/222)
demonstrates execution, network access, DNS, schedules and backups on a
dedicated server. Record Cloud separately. Local metadata cannot establish
that the server's management address is its public ingress address.
