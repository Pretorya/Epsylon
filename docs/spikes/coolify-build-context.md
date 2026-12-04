# Spike: Coolify build context for generated Compose

| | |
| --- | --- |
| **Date** | 2026-12-03 |
| **Status** | Go, as a Docker Compose Application from git. A Compose Service cannot receive the source. |
| **Issue** | [#39](https://github.com/Pretorya/Epsylon/issues/39) |
| **Feeds** | [#40](https://github.com/Pretorya/Epsylon/issues/40) |
| **Supersedes** | The "Do not create an Application" section of [coolify-api-v4.md](./coolify-api-v4.md), for the source path only |

This note is from Coolify `main` at `c0e7dd7` (3 December 2026): `openapi.yaml`,
`ServicesController`, `ApplicationDeploymentJob`, `Application::loadComposeFile`,
and `StartService`. No live Coolify instance was called. [#42](https://github.com/Pretorya/Epsylon/issues/42)
is the first trial with a real token.

The product version is still v4. The HTTP API is `/api/v1`.

## Decision

**No-go for a Compose Service.** `POST /api/v1/services` and
`PATCH /api/v1/services/{uuid}` accept base64 `docker_compose_raw` and do not
accept `git_repository`. The Service schema has no git field. Coolify writes
that compose file to `/data/coolify/services/{uuid}/docker-compose.yml` and
runs `docker compose --project-directory` on that directory. Nothing in the
Services API copies the Next.js tree there. `context: ..` in the generated
file is the parent of that directory, not the application source.

`PATCH /api/v1/services/{uuid}/applications/{app_uuid}` updates the URL and
the display name of one container parsed from the compose file. It is not a
git source.

**No-go for `POST /api/v1/applications/dockerfile`.** That route creates a
Dockerfile application without git. The body is the Dockerfile text. It has
no build context for `package.json` or the app directory.

**No-go for a Dockerfile Application from git as the 0.1 path.**
`build_pack: dockerfile` can clone a repository and build `.epsylon/Dockerfile`,
and it drops the Postgres service that the generated Compose file owns.
Splitting the database into a separate Coolify database is a larger change
than 0.1.

**Go: an Application with `build_pack: dockercompose` created from git.**
Coolify clones the repository, reads `.epsylon/docker-compose.yml` from that
clone, and builds the `app` service inside the clone. Postgres stays in the
same file. [#40](https://github.com/Pretorya/Epsylon/issues/40) follows this
note, not the Services-only rule in the earlier spike. That earlier rule
still describes env upsert, the `https://` URL, and the uuid that
[#38](https://github.com/Pretorya/Epsylon/issues/38) saves.

## Create

`POST /api/v1/applications/public`

Required body fields:

| Field | Value |
| --- | --- |
| `project_uuid` | Same resolution as today (`GET /api/v1/projects`, or `COOLIFY_PROJECT_UUID`). |
| `server_uuid` | Same resolution as today (`GET /api/v1/servers`, or `COOLIFY_SERVER_UUID`). |
| `environment_name` | `production`, unless `environment_uuid` is sent instead. |
| `git_repository` | From `EPSYLON_GIT_REPOSITORY`. |
| `git_branch` | From `EPSYLON_GIT_BRANCH`. |
| `build_pack` | `dockercompose`. |
| `base_directory` | `/` |
| `docker_compose_location` | `/.epsylon/docker-compose.yml` |
| `docker_compose_domains` | `[{ "name": "app", "domain": "https://<COOLIFY_DOMAIN>" }]` |
| `instant_deploy` | `true` |
| `autogenerate_domain` | `false` |

`201` body: `{ "uuid": string }`. Save that uuid as
`target.coolify.applicationUuid`. The field name stays. After this path it is
an **application** uuid. [#38](https://github.com/Pretorya/Epsylon/issues/38)
stored a **service** uuid. `GET /api/v1/applications/{uuid}` returns 404 for
that old value. [#40](https://github.com/Pretorya/Epsylon/issues/40) then
creates the Application and overwrites the field. It does not `PATCH` the old
service, and it does not delete it.

Do not send `docker_compose_raw`. Coolify reads the compose file from the
clone (`Application::loadComposeFile`). Do not send `domains` or `urls` for
this build pack. `autogenerate_domain` is ignored for `dockercompose`; the
public name is `docker_compose_domains`. The key on each entry is `domain`,
not the `url` key used by the Services API.

`name` may still be `project.name`.

## Git coordinates

Do not add a manifest field and do not bump `schemaVersion`. ADR-0004 keeps
manifest v1 frozen. [#40](https://github.com/Pretorya/Epsylon/issues/40) allows
an optional null field only when one is required. This path does not need one.

| Env | When it is missing |
| --- | --- |
| `EPSYLON_GIT_REPOSITORY` | `DEPLOY_PREREQUISITE` |
| `EPSYLON_GIT_BRANCH` | `DEPLOY_PREREQUISITE` |

Both are process environment only. Do not write them to `epsylon.yaml` or
`.epsylon/`. Do not read `git remote` inside the command. A private repository
is out of scope: `POST /api/v1/applications/private-github-app` and
`POST /api/v1/applications/private-deploy-key` exist and need a GitHub App or
a deploy key already stored in Coolify. [#40](https://github.com/Pretorya/Epsylon/issues/40)
uses the public route only. A Coolify git-access error on that route is
`DEPLOY_FAILED`.

`.epsylon/docker-compose.yml` and `.epsylon/Dockerfile` must already be
committed and pushed on `EPSYLON_GIT_BRANCH`. [#40](https://github.com/Pretorya/Epsylon/issues/40)
does not push. If the compose file is absent, Coolify reports that the file
was not found at `/.epsylon/docker-compose.yml` on that branch.

## Build context

Coolify runs Compose with `--project-directory` set to `base_directory`, not
to the directory that contains the compose file. Relative `build.context`
values resolve from `/` when `base_directory` is `/`.
`ApplicationDeploymentJob::ensure_compose_build_contexts_inside_repository`
rejects a context that leaves the clone. The generated `context: ..` is
rejected before the image build.

[#40](https://github.com/Pretorya/Epsylon/issues/40) changes the generated app
service to:

```yaml
build:
  context: .
  dockerfile: .epsylon/Dockerfile
```

`context: .` is the repository root, which is the Coolify base directory.
The Dockerfile path is relative to that context. A local
`docker compose -f .epsylon/docker-compose.yml build` must pass
`--project-directory` as the repository root, or Compose looks for
`.epsylon/.epsylon/Dockerfile`.

Do not set `docker_compose_custom_build_command` to skip the context check.

## Update and env

Second deploy, when `GET /api/v1/applications/{uuid}` succeeds:

`PATCH /api/v1/applications/{uuid}`

Send `git_repository`, `git_branch`, `build_pack: dockercompose`,
`base_directory`, `docker_compose_location`, and `instant_deploy: true`.
Send `docker_compose_domains` only when the hostname is not already the one
from the previous response. The Application schema does not list a `domains`
array on GET. Keep the last `docker_compose_domains` value the command itself
sent, the same way the service path remembers the create or update response.

Env bulk moves with the resource:

`PATCH /api/v1/applications/{uuid}/envs/bulk`

Body shape is unchanged: `{ "data": [ { "key", "value", "is_shown_once" } ] }`.
`201`. `is_shown_once: true` is still permanent. Secret values still come from
the process environment at deploy time and are still never written to disk.
`COOLIFY_TOKEN` is still not one of those variables. `POSTGRES_PASSWORD` stays
an env value referenced by the compose file.

## Go / no-go for `#40`

**Go**, on the Application calls above.

- [ ] Create and update use `/api/v1/applications`, not `/api/v1/services`.
- [ ] `build_pack` is `dockercompose`. `base_directory` is `/`. `docker_compose_location` is `/.epsylon/docker-compose.yml`.
- [ ] `git_repository` and `git_branch` come from `EPSYLON_GIT_REPOSITORY` and `EPSYLON_GIT_BRANCH`. A missing value is `DEPLOY_PREREQUISITE`.
- [ ] No new manifest field. `schemaVersion` stays 1.
- [ ] The generated compose `build.context` is `.`, and `dockerfile` stays `.epsylon/Dockerfile`.
- [ ] Domains go in `docker_compose_domains` as `{ "name": "app", "domain": "https://…" }`. `autogenerate_domain` is `false`.
- [ ] The command does not send `docker_compose_raw` and does not push git.
- [ ] `target.coolify.applicationUuid` stores the application uuid from the `201` body. A stored service uuid is replaced by creating the Application.
- [ ] Env bulk targets `/api/v1/applications/{uuid}/envs/bulk`. Secrets stay out of the file and out of the command output.
- [ ] Private GitHub App and deploy-key creates are not implemented.
- [ ] No live call was part of this spike.

## Sources

- Coolify `main` `c0e7dd7` (3 December 2026), `openapi.yaml`: `POST /applications/public`, `PATCH /applications/{uuid}`, `PATCH /applications/{uuid}/envs/bulk`, `POST /services`, `PATCH /services/{uuid}`, `PATCH /services/{uuid}/applications/{app_uuid}`.
- `app/Jobs/ApplicationDeploymentJob.php`: `deploy_docker_compose_buildpack`, `ensure_compose_build_contexts_inside_repository`.
- `app/Models/Application.php`: `loadComposeFile`.
- `app/Actions/Service/StartService.php` and `app/Models/Service.php`: service workdir `/data/coolify/services/{uuid}`.
- `bootstrap/helpers/shared.php`: `service_configuration_dir`.
