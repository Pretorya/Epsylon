# ADR-0007: Private git source for `deploy`

| | |
| --- | --- |
| **Status** | Accepted |
| **Date** | 2026-12-07 |
| **Depends on** | [ADR-0001](./0001-canonical-architecture-and-stack.md), [ADR-0006](./0006-deploy-packaging-and-governance.md) |
| **Spike** | [coolify-private-repositories.md](../spikes/coolify-private-repositories.md) (#62) |

## Context

`deploy` creates a Docker Compose application with
`POST /api/v1/applications/public`. Coolify clones the repository without
credentials, so a private repository fails at clone time
([coolify-build-context.md](../spikes/coolify-build-context.md),
[deploy.md](../deploy.md)).

The spike compared the three Coolify routes for a private repository (deploy
key, GitHub App, HTTPS credentials). Most applications that leave Vercel live
in a private repository.

## Decision

### Route: a deploy key that already exists in Coolify

When `COOLIFY_PRIVATE_KEY_UUID` is set, `deploy` creates the application with
`POST /api/v1/applications/private-deploy-key` and sends `private_key_uuid`.
When it is not set, `deploy` keeps the public route, unchanged.

- Epsylon carries the key's **uuid** only. The private key is added to Coolify
  once, in the UI or with `POST /api/v1/security/keys`, by the user. Epsylon
  never reads, generates, sends, or stores key material.
- The matching public key is a **read-only deploy key** on the one repository.
- The rest of the body is unchanged: `build_pack: dockercompose`,
  `docker_compose_location`, `docker_compose_domains`, no `instant_deploy`
  (#59), then the environment variables and `POST /api/v1/deploy`.

The GitHub App route is not implemented now: it needs an OAuth setup in the
Coolify UI that a CLI cannot do. HTTPS credentials are rejected: Coolify refuses
them for github.com, and Epsylon would carry a git token on every call.

### Inputs

| Input | Where | Notes |
| --- | --- | --- |
| Key reference | Env `COOLIFY_PRIVATE_KEY_UUID` | Its presence selects the deploy-key route. Not a secret, but tied to one Coolify instance, so it is **not** written to `epsylon.yaml`, like the other `COOLIFY_*` inputs |
| Repository | Env `EPSYLON_GIT_REPOSITORY` | See the URL rules below |
| Branch | Env `EPSYLON_GIT_BRANCH` | Unchanged |

`schemaVersion` stays 1. The manifest does not change.

### Repository URL on the deploy-key route

Coolify clones over SSH on this route.

| `EPSYLON_GIT_REPOSITORY` | Sent as `git_repository` |
| --- | --- |
| `git@host:owner/repo.git` or `ssh://user@host/…` | As given |
| `https://github.com/owner/repo` or `…/repo.git` | `git@github.com:owner/repo.git` |
| `https://` on another host | Refused with `DEPLOY_PREREQUISITE`: give the SSH form. Epsylon does not guess another host's SSH user or port |

The public route keeps the 0.1 rule: a github.com URL becomes `owner/repo`.

### Existing applications

`PATCH /api/v1/applications/{uuid}` does not accept `private_key_uuid`; the key
is fixed when the application is created.

- An application created on the deploy-key route is updated as today. `deploy`
  does not send `private_key_uuid` on `PATCH`.
- `deploy` cannot move an existing public application to a key. When
  `COOLIFY_PRIVATE_KEY_UUID` is set and the saved application was created
  without one, the command stops with `DEPLOY_PREREQUISITE` and says to delete
  the application in Coolify, or set `target.coolify.applicationUuid` to `null`,
  then deploy again. It does not delete anything itself.
- `GET /api/v1/applications/{uuid}` hides `private_key_id` (checked live on
  Coolify v4 for issue #72), so `deploy` tells the two apart by `git_repository`:
  the deploy-key route stores the SSH URL (`git@host:owner/repo.git`), the public
  route stores `owner/repo` or an HTTPS URL.

### Errors

| Coolify answer | Epsylon |
| --- | --- |
| `404 Private Key not found.` on create | `DEPLOY_PREREQUISITE`: the uuid is not a key of this team |
| Clone failure during the build | Reported by the deployment, not by `deploy` (`--wait`, #60, surfaces it) |

## Consequences

- A private repository on any SSH git host deploys without Epsylon touching a
  credential.
- The user does a one-time setup outside Epsylon: generate a key pair, add the
  public key as a read-only deploy key on the repository, add the private key to
  Coolify. `docs/deploy.md` documents it (#64).
- Switching an application between public and private needs a new application.
- A GitHub App route can be added later beside this one, selected by a
  different variable, without changing the manifest.
- #64 implements this ADR; the spike note holds its checklist.
