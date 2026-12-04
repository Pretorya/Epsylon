# Spike: Coolify v4 API for Compose deploy

| | |
| --- | --- |
| **Date** | 2026-12-03 |
| **Status** | Go, with the caveats in the checklist |
| **Issue** | [#17](https://github.com/Pretorya/Epsylon/issues/17) |
| **Feeds** | [#18](https://github.com/Pretorya/Epsylon/issues/18) `epsylon deploy` |
| **ADR** | [ADR-0006](../adr/0006-deploy-packaging-and-governance.md) |

This note is from the Coolify `v4.x` OpenAPI
(`https://github.com/coollabsio/coolify/blob/v4.x/openapi.yaml`) and the
services controller on that branch, read on 3 December 2026. No live Coolify
instance was called. `#18` should treat any behaviour that depends on a running
proxy or a real token as still unverified.

Coolify the product is v4. The HTTP API on that branch is **`/api/v1`**, not
`/api/v4`.

## Auth and base URL

| Piece | Value |
| --- | --- |
| Base URL | `{origin}/api/v1` |
| Cloud example | `https://app.coolify.io/api/v1` |
| Self-hosted | Same path on the instance origin, for example `https://coolify.example.com/api/v1` |
| Header | `Authorization: Bearer <token>` |
| Scheme | HTTP bearer (`bearerAuth` in the OpenAPI) |
| Token | Created in the Coolify UI under **Keys & Tokens / API tokens** |
| Body | `Content-Type: application/json` |

The token is team-scoped. `401` means unauthenticated. `400` with
`Invalid token.` means the token did not resolve to a team.

`COOLIFY_TOKEN` stays in the process environment. It is never written to
`epsylon.yaml` or `.epsylon/`.

`target.coolify.apiUrl` (or `COOLIFY_URL` when the manifest value is null) is
the **origin**, without a path and without userinfo. The client appends
`/api/v1`. If the stored URL already ends with `/api/v1`, do not append it
again. Manifest wins when both the manifest and `COOLIFY_URL` are set
(ADR-0006).

`GET /api/v1/health` returns `OK` and does not prove the token. `validate()`
should follow it with an authenticated call such as `GET /api/v1/projects`.

## Do not create an Application

`POST /api/v1/applications/dockercompose` is not in the current `v4.x` OpenAPI.
It used to create a **Service** while the applications API could not read that
uuid back (`GET /applications/{uuid}` returned 404). The Terraform provider
removed its Compose application resource for that reason (May 2026).

`epsylon deploy` must use the **Services** API. `target.coolify.applicationUuid`
stores that **service** uuid. The field name stays as in the manifest v1 schema.

## Compose create

`POST /api/v1/services`

Required body fields:

| Field | Notes |
| --- | --- |
| `project_uuid` | From `GET /api/v1/projects`. Not in `epsylon.yaml`. |
| `server_uuid` | From `GET /api/v1/servers`. Not in `epsylon.yaml`. |
| `environment_name` or `environment_uuid` | At least one. `production` is a reasonable default when the project has that environment. |
| `docker_compose_raw` | **Base64** of `.epsylon/docker-compose.yml`. Do not send plain YAML. |
| `instant_deploy` | `true` to queue the first start in the same call. Default is `false`. |

Also send `name` from `project.name`. Do not send `type` together with
`docker_compose_raw`; the API rejects that pair.

`destination_uuid` is required only when the server has more than one Docker
destination.

`201` body: `{ "uuid": string, "domains": string[] }`. Persist `uuid` as
`target.coolify.applicationUuid` for the next run. The spike does not write the
manifest; `#18` should print the uuid and tell the user to save it.

`409` means a domain conflict. The message tells the caller to retry with
`force_domain_override: true`. Do not set that flag on the first attempt.

## Compose update

`PATCH /api/v1/services/{uuid}`

Send a new base64 `docker_compose_raw` when `.epsylon/docker-compose.yml`
changed. `instant_deploy: true` queues a redeploy in the same call.

`GET /api/v1/services/{uuid}` returns the service, including
`docker_compose_raw` (the compose text) and `docker_compose` (Coolify's parsed
copy). The Service schema does **not** list `domains`. Create and update
responses do. To skip an unchanged hostname (ADR-0006), compare the desired URL
with the `domains` array from the last create or update response before sending
`urls` again. Do not guess a domains field on GET.

`POST /api/v1/services/{uuid}/start` queues a start and pulls images first.
Use it when `instant_deploy` was left false. `200` body:
`{ "message": "Service starting request queued." }`.

## Environment variables and secrets

Values are **not** in the manifest. `#18` reads each
`environment.variables[].name` from the process environment at deploy time.
A missing value for a `required: true` name is `DEPLOY_PREREQUISITE`, same as a
missing token or a missing compose file.

| Call | Role |
| --- | --- |
| `POST /api/v1/services/{uuid}/envs` | Create one variable: `{ "key", "value", "is_shown_once" }`. `409` if the key already exists. |
| `PATCH /api/v1/services/{uuid}/envs/bulk` | Upsert many. Body is `{ "data": [ { "key", "value", "is_shown_once" } ] }`. `201`. |
| `GET /api/v1/services/{uuid}/envs` | List keys. Locked values are hidden. |

For a second deploy, use the bulk upsert so existing keys are updated instead of
`409`. Set `is_shown_once: true` when the manifest marks the name `secret: true`.
A lock is permanent: sending `false` later does not unlock it. Never log the
values. `COOLIFY_TOKEN` is not one of these variables.

## Domain and TLS

There is no separate "enable TLS" flag. TLS is the Coolify proxy (Traefik on a
normal install) terminating HTTPS for a service URL that starts with `https://`.

On create or update, `urls` is:

```json
[{ "name": "app", "url": "https://app.example.com" }]
```

`name` is the Compose service name (`app` in the generated file). `url` may be
a comma-separated list. An `https://` URL is the MVP signal that the public
entrypoint should get a certificate from the proxy already configured on the
Coolify server. Epsylon does not provision that proxy or DNS.

`POST /api/v1/services/{uuid}/dns` creates a Cloudflare record. Automatic DNS is
out of MVP scope. Skip it.

`is_container_label_escape_enabled` defaults to `true`, which escapes `$` in
**labels**. The generated Compose file has no labels that expand environment
variables. Leave the default. Compose `${POSTGRES_PASSWORD}` lives in the YAML
body, not in a label. `#18` should confirm on a real instance that those
interpolations survive base64 upload unchanged.

## Lookup before the first create

| Call | Use |
| --- | --- |
| `GET /api/v1/projects` | Choose `project_uuid`. |
| `GET /api/v1/servers` | Choose `server_uuid`. |
| `GET /api/v1/services` | See services already created by this token. |

`target.coolify.teamSlug` is not a parameter of these calls. The token already
selects the team. `#18` does not need to send the slug. It may warn if the user
set a slug and the API later exposes a team name that disagrees.

If the token can see exactly one project and one server, use them. If it can see
more than one, stop with `DEPLOY_PREREQUISITE` and name what is missing. Do not
add manifest fields in `#18` unless the schema version changes; v1 is frozen.
Until then, `COOLIFY_PROJECT_UUID` and `COOLIFY_SERVER_UUID` are optional
process-environment overrides when the lists are ambiguous.

## Go / no-go for `#18`

**Go.** The Services API can create a Compose stack, replace its compose file,
upsert env vars by name, attach an `https://` URL, and queue a start. That
matches ADR-0006 without a new manifest version.

`#18` is not a go until the implementer keeps these checks:

- [ ] Base URL is `{origin}/api/v1`. The product version is v4; the path is not `/api/v4`.
- [ ] Auth header is `Authorization: Bearer` from `COOLIFY_TOKEN` only.
- [ ] Create uses `POST /api/v1/services` with base64 `docker_compose_raw`. Do not call `POST /api/v1/applications/dockercompose`.
- [ ] `target.coolify.applicationUuid` is the service uuid from the `201` body.
- [ ] A second deploy `PATCH`es that service and bulk-upserts envs. It does not create another service.
- [ ] `urls` is omitted when the hostname is already the one stored from the previous response.
- [ ] Public URL is `https://…` so the existing Coolify proxy can terminate TLS. No DNS API calls.
- [ ] Secret values are read from the environment at deploy time, sent with `is_shown_once: true`, and never written to disk.
- [ ] Missing token, missing compose file, or a required env name with no value returns `DEPLOY_PREREQUISITE`.
- [ ] Zero or several projects or servers is `DEPLOY_PREREQUISITE` unless `COOLIFY_PROJECT_UUID` / `COOLIFY_SERVER_UUID` selects one.
- [ ] `teamSlug` is not sent.
- [ ] `is_container_label_escape_enabled` stays at the default until a live check shows `${…}` in the compose body was corrupted.
- [ ] No live call was part of this spike. The first real token test belongs to `#18`.

## Sources

- Coolify `v4.x` OpenAPI: `openapi.yaml` servers entry, `bearerAuth`, `POST /services`, `PATCH /services/{uuid}`, `POST /services/{uuid}/start`, `POST /services/{uuid}/envs`, `PATCH /services/{uuid}/envs/bulk`.
- Create-service reference: <https://coolify.io/docs/api/endpoints/services/create-service>
- Deprecated Compose application route: Terraform provider commit `ed74524` (13 May 2026), which removed `coolify_docker_compose_application` because the old route created a Service the applications API could not read.
