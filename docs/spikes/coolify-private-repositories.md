# Spike: Coolify routes for a private repository

| | |
| --- | --- |
| **Date** | 2026-12-06 |
| **Status** | Go, with a deploy key that already exists in Coolify (`private_key_uuid`) |
| **Issue** | [#62](https://github.com/Pretorya/Epsylon/issues/62) |
| **Feeds** | [#63](https://github.com/Pretorya/Epsylon/issues/63) (ADR-0007), [#64](https://github.com/Pretorya/Epsylon/issues/64) |

This note is from Coolify `main` at `d79e91c` (5 December 2026): `openapi.yaml`,
`app/Http/Controllers/Api/ApplicationsController.php`
(`create_application`, `update_by_uuid`), and `app/Rules/ValidGitRepositoryUrl.php`.
No live Coolify instance was called.

Today `deploy` uses `POST /api/v1/applications/public`, so Coolify clones the
repository without credentials ([coolify-build-context.md](./coolify-build-context.md)).

## The three routes

| | Deploy key | GitHub App | HTTPS credentials |
| --- | --- | --- | --- |
| Create | `POST /applications/private-deploy-key` | `POST /applications/private-github-app` | `POST /applications/public` |
| Credential field | `private_key_uuid` (required) | `github_app_uuid` (required) | `git_https_username`, `git_https_password` |
| Credential lives in | Coolify, `POST /security/keys` or the UI | Coolify source, set up in the UI | Sent by the caller on each create or update |
| Hosts | Any SSH git host (GitHub, GitLab, Gitea, self-hosted) | github.com and GitHub Enterprise | **Custom hosts only.** Coolify rejects them for github.com: "Use a GitHub App" |
| `git_repository` | SSH form: `git@github.com:owner/repo.git` or `ssh://…` | Repository the app can see | `https://…` |
| Scope on GitHub | One repository, read-only key | Every repository the installation covers | Whatever the token covers |
| Setup outside Epsylon | Add the public key as a deploy key on the repository; add the private key to Coolify | Register a GitHub App, install it, connect it in Coolify (OAuth) | Create a token on the git host |
| Change on `PATCH /applications/{uuid}` | `private_key_uuid` is **not** accepted: the key is fixed at create time | `github_app_uuid` accepted | Accepted; `null` removes them |
| Rest of the body | Same as today: `build_pack: dockercompose`, `docker_compose_location`, `docker_compose_domains`, `instant_deploy` | Same | Same |

All three run the same validation for `docker_compose_domains` and
`build_pack`, so the Compose path chosen in 0.1 does not change.

## Decision

**Go for the deploy key, referenced by `private_key_uuid`.**

- **Epsylon never handles key material.** The user adds the private key to
  Coolify once (UI or `POST /security/keys`) and gives Epsylon its uuid. A uuid is
  not a secret; the key stays in Coolify.
- **Least privilege.** A GitHub deploy key is read-only and bound to one
  repository. A GitHub App installation usually covers more.
- **Scriptable and host-neutral.** It works for GitHub, GitLab, and self-hosted
  Gitea over SSH. The GitHub App needs an OAuth round trip in the Coolify UI that
  a CLI cannot do.
- **Same create shape.** Only the route, `private_key_uuid`, and the repository
  URL form change.

**Not now: GitHub App.** Useful for teams with many repositories, and Coolify
can then react to pushes. It needs `github_app_uuid` from `GET /github-apps`
after a UI setup. A later issue can add it beside the deploy key.

**No-go: HTTPS credentials.** Coolify refuses them for github.com, and Epsylon
would have to carry a git token on every create and update.

### Inputs for ADR-0007 to settle

| Input | Proposal |
| --- | --- |
| Key reference | Environment variable `COOLIFY_PRIVATE_KEY_UUID`. Its presence selects the deploy-key route. Not written to `epsylon.yaml`, like the other `COOLIFY_*` inputs |
| Repository URL | `EPSYLON_GIT_REPOSITORY` in SSH form. With a key uuid, Epsylon converts `https://github.com/owner/repo(.git)` to `git@github.com:owner/repo.git`, and sends any SSH form as given |
| Existing application | An application created from the public route keeps it. Switching an existing application to a key is not possible through `PATCH`; the message says to delete it in Coolify (or clear `applicationUuid`) and deploy again |
| Missing key | A uuid Coolify does not know returns `404 Private Key not found.` Map it to `DEPLOY_PREREQUISITE` |
| Manifest | No new field. `schemaVersion` stays 1 |

## Side findings for #58 and #59

Read from the same controller; still to confirm on a live instance (#58).

- **Create.** With `instant_deploy: true`, `create_application` calls
  `queue_application_deployment` before it answers `201`. Epsylon sends the
  environment variables after that answer, so the first build can start without
  them. This is the first doubt of #58, seen in the code.
- **Update.** `update_by_uuid` also queues a deployment when `instant_deploy` is
  `true`, before it answers. Epsylon sends `PATCH` and then the variables, so a
  redeploy can also build with the previous values. The second doubt of #58 is
  answered: `PATCH` does deploy, but too early.
- **Skipped deployment.** When `queue_application_deployment` returns
  `skipped`, both routes answer `200` with `{ "message": … }` and **no `uuid`**.
  Epsylon's client then fails with "Coolify did not return an application uuid."
  #59 should handle that answer.
- **Explicit deploy.** `POST /api/v1/deploy` deploys by uuid or tag. Creating with
  `instant_deploy: false`, pushing the variables, then calling `/deploy` avoids
  both races. This is the shape #59 proposes.

## Checklist for #64

- [ ] `COOLIFY_PRIVATE_KEY_UUID` set → `POST /api/v1/applications/private-deploy-key` with `private_key_uuid`; unset → public route as today
- [ ] Repository sent in SSH form on that route
- [ ] `PATCH` never sends `private_key_uuid`
- [ ] `404 Private Key not found.` → `DEPLOY_PREREQUISITE`
- [ ] The key uuid is not written to `epsylon.yaml` and the private key never passes through Epsylon
- [ ] `docs/deploy.md` explains the one-time setup: deploy key on the repository, private key in Coolify

## Sources

- Coolify `main` `d79e91c`, `openapi.yaml`: `POST /applications/public`,
  `POST /applications/private-github-app`, `POST /applications/private-deploy-key`,
  `PATCH /applications/{uuid}`, `POST /security/keys`, `GET /github-apps`, `POST /deploy`.
- `ApplicationsController::create_application`: HTTPS credentials refused for
  github.com and for non-public routes; `private_key_uuid` lookup by team;
  `queue_application_deployment` when `instant_deploy` is true.
- `ApplicationsController::update_by_uuid`: allowed fields (no `private_key_uuid`);
  deployment queued when `instant_deploy` is true.
- `ValidGitRepositoryUrl`: accepts `user@host:path`, `ssh://`, `https://`, `git://`.
