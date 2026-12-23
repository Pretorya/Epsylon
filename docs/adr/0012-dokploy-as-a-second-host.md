# ADR-0012: Dokploy as a second deployment host

| | |
| --- | --- |
| **Status** | Accepted |
| **Date** | 2026-12-16 |
| **Depends on** | [ADR-0001](./0001-canonical-architecture-and-stack.md), [ADR-0003](./0003-json-output-contract.md), [ADR-0006](./0006-deploy-packaging-and-governance.md), [ADR-0007](./0007-private-git-source.md), [ADR-0009](./0009-vercel-crons-as-coolify-scheduled-tasks.md), [ADR-0010](./0010-init-update-manifest-merge.md), [ADR-0011](./0011-postgres-standalone-database-and-backups.md) |
| **Spike** | [dokploy-api.md](../spikes/dokploy-api.md) (#160) |
| **Issue** | #161 |

## Context

ADR-0001 kept Dokploy for later, behind the `Target` interface. The spike ran
the dogfood app on a self-hosted Dokploy v0.31.12 with the layout of ADR-0011:
one Docker Compose application, one standalone Postgres, S3 backups and
scheduled tasks. It works, with differences that Coolify users never see:

- Compose resolves the build context from `.epsylon/`, not from the root.
- The variables of an application are one text, replaced as a whole.
- A hostname can be attached twice. Nothing warns, and in the spike the last
  service deployed received all the requests.
- Backup retention is a number of files, not of days.
- `deploy` answers before the deployment has an id.

## Decision

### The manifest names one host

`target` holds exactly one block, `coolify` or `dokploy`. The block is the
choice of host: there is no separate field that could contradict it.

```yaml
target:
  dokploy:
    apiUrl: null          # or DOKPLOY_URL
    composeId: null       # written by deploy
    postgresId: null      # written by deploy, optional
    backup:               # optional; no block, no backup schedule
      destinationId: …    # a Dokploy S3 destination, by id
      schedule: "0 3 * * *"
      keepLast: 30        # how many dumps Dokploy keeps
```

- `schemaVersion` stays 1. Every manifest valid in 0.4 stays valid and means
  the same thing. Epsylon 0.4 rejects a manifest with `target.dokploy`.
- Both blocks, or none, is `MANIFEST_INVALID`, with a message that says to keep
  one.
- The ids keep Dokploy's names. `deploy` writes them **in quotes**: Dokploy ids
  mix letters, digits, `-` and `_`, and YAML reads an id such as `12e5` as a
  number.

`epsylon init --target <coolify|dokploy>` writes the block; the default stays
`coolify`. `init --update` keeps `target.*` (ADR-0010), so `--target` with
`--update` is `INIT_FAILED`. `init --force` without `--target` keeps the host of the
manifest it replaces, so that it does not change by accident. Moving an application from one host to the other
is out of scope: replacing the block by hand starts a new deployment, and the
old one stays where it is.

### Credentials and inputs

Same rules as ADR-0006: from the environment, never in `epsylon.yaml` or
`.epsylon/`, never copied onto the application.

| Variable | Required | Notes |
| --- | --- | --- |
| `DOKPLOY_API_KEY` | yes | Sent as `x-api-key` |
| `DOKPLOY_URL` | when `target.dokploy.apiUrl` is null | The manifest wins. Same warning as Coolify on `http://` |
| `DOKPLOY_DOMAIN` | yes | Public hostname |
| `DOKPLOY_ENVIRONMENT_ID` | when the key sees more than one project | Where to create the application. With one project, its default environment |
| `DOKPLOY_SSH_KEY_ID` | for a private repository | Id of a key already in Dokploy. URL rules of ADR-0007 |
| `EPSYLON_GIT_REPOSITORY`, `EPSYLON_GIT_BRANCH` | yes | Shared with Coolify |

`COOLIFY_*` variables are ignored with a Dokploy manifest, and the reverse.
Epsylon does not create projects or SSH keys. Unlike Coolify, Dokploy lets an
existing application change its SSH key, so a public application can become
private without being created again.

### Which Dokploy

`deploy` and `status` stop with `DEPLOY_PREREQUISITE` before any write when
`settings.isCloud` is true: Dokploy Cloud is not supported. Remote servers are
not supported either: when Dokploy refuses to create a service without a
`serverId`, the message says so instead of blaming the key. Swarm stacks
(`composeType: stack`) are out of scope. The docs name the version checked.

### Build context

`plan` writes `context: ..` for Dokploy and keeps `context: .` for Coolify.
`deploy` refuses a Compose file whose context is for the other host and says to
run `epsylon plan` again. The other choice, replacing Dokploy's whole Compose
command, would make Epsylon maintain flags that Dokploy changes.

Dokploy writes the variables to `.epsylon/.env` in the clone before the build.
The final image does not contain that file, but the builder stage does:
`MIGRATION.md` says to add `.epsylon/.env` to the project's `.dockerignore`.
`plan` does not write that file, which belongs to the user.

### Variables: read, merge, write

On every deploy, `deploy` reads the application's text and:

1. replaces the entries it has a value for, and adds the missing ones;
2. leaves every other line as it is, comments included;
3. never removes a name. One that is no longer in the manifest stays, as on
   Coolify;
4. sends the text only if it changed, with `createEnvFile: true`.

`KV_PASSWORD` (#141) is generated once when the application does not have it, as
on Coolify.

The text is parsed first. If it cannot be read without doubt, `deploy` stops
and changes nothing. An edit made in Dokploy between the read and the write is
lost: Dokploy has no conditional update.

`deploy` stops with `DEPLOY_PREREQUISITE`, naming the variable and never its
value, when a value:

- contains `${`: Compose would expand it, and Dokploy leaves no way to escape
  it;
- contains a carriage return: dotenv turns it into a line feed;
- contains `'`, `"` and a backtick together: no dotenv quoting can hold it.

A value on several lines, such as a PEM key, goes through intact (#163).

Dokploy has no equivalent of Coolify's locked variables: anyone with access to
the application can read them. `docs/deploy.md` says so.

### Domain

`deploy` attaches `DOKPLOY_DOMAIN` to the `app` service with `https: true`,
`certificateType: letsencrypt` and port 3000, before the deployment, because
Dokploy applies domains when it deploys. It never changes or deletes another
domain.

Before attaching it, `deploy` searches the domains of the organization
(`overview.domains`). When another service has the hostname, it stops with
`DEPLOY_PREREQUISITE` and names that service. With `--take-over-domain`, it
attaches the hostname anyway, lists the other service in `domainConflicts`, and
warns that this application may receive all the traffic, where Coolify shares
it. A key with limited access sees fewer services, so the search can miss one.

### Deployment id and `--wait`

`deploy` lists the deployments, starts one with a unique title, then looks for
a new id. Dokploy replaces the title with the commit message, so the id is what
is followed.

- One new deployment: it is ours.
- Several: the one that still has our title. If none has it, the command says
  that the deployment started and could not be identified, with
  `DEPLOY_FAILED`.
- None yet: the job is queued. Without `--wait`, `deploy` looks for up to 30
  seconds, then returns `deploymentUuid: null`. With `--wait`, it looks until
  the timeout.

Dokploy's statuses map to the existing ones: `running` is `in_progress`, `done`
is `finished`, `error` is `failed`, `cancelled` is `cancelled-by-user`. `done`
can come before the app answers, so `--wait` still requests the URL.

### Postgres

The layout of ADR-0011: `<project.name>-postgres`, `postgres:16-alpine`,
database and user `epsylon`, a generated password, no external port, same
environment as the application. The application reaches it at its `appName`,
which Dokploy gives on create.

Two things differ:

- Dokploy returns the password to the key. When a connection variable is
  missing from the application, `deploy` sets it again instead of stopping. The
  password is dropped after use, and never printed, logged or written to disk.
- No Dokploy application predates this layout, so `--create-database` has
  nothing to protect: it is accepted and changes nothing.

Creating the database does not start it. `deploy` starts it when Dokploy
reports it as `idle` or `error`. It stops with `DEPLOY_PREREQUISITE` when `postgresId` is
not found or the database has an external port, as on Coolify.

### Backups

- **Retention is `keepLast`**, the number Dokploy understands. Converting
  `retentionDays` was rejected: seven days are seven files only for a daily
  schedule, and a backup run by hand would shorten the history without a word.
- **The destination is named by id.** Dokploy's destination routes return the
  S3 secret key, so Epsylon never calls them. `docs/deploy.md` gives a command
  that lists ids and names only.
- The region stays declared in `compliance.backup.destinationRegion`, with the
  checks of ADR-0011 before any call.
- The schedule is synced **before** the application is deployed. Epsylon cannot
  check the destination id on its own, and Dokploy refuses an unknown one: this
  way the run stops before touching the application.
- Epsylon's schedule is the one on its database with that `destinationId`. It
  updates `schedule` and `keepLatestCount`, deletes a second one to the same
  destination, never changes `enabled`, and leaves the others alone.
- The REST API has no restore. `MIGRATION.md` describes Dokploy's screen and
  the `gunzip | pg_restore` command.

### Crons

ADR-0009 applies: same names, same command, same ownership by the prefix
`epsylon cron `, same sync after the deployment starts. Dokploy needs
`shellType: sh` and `serviceName: app`. `deploy` sends `timezone: UTC`, so there
is no time zone warning. Dokploy accepts an invalid expression without a word,
so `deploy` also checks that each field holds only cron characters.

Dokploy has no failure counter. `consecutiveFailures` is counted from the runs
it keeps, at most ten, and `disabledReason` is `null`.

### Output

The `--json` fields keep their names on both hosts: `serviceUuid`,
`applicationUuid`, `deploymentUuid` and `database.uuid` hold Dokploy ids, and
`backup.storage` holds the destination id. Renaming them would break consumers
(ADR-0003) for no gain.

`deploy` and `status` gain one optional field, `data.host`: `coolify` or
`dokploy`. What Dokploy does not report is `null`, such as a backup's `size`.
`status --drift` uses the existing kinds. For `status --probe`, the server is
the host of the Dokploy URL, reported with the new `source` value
`dokploy-url`.

### Compliance rules

`backups-eu` is `mixed` with `target.dokploy.backup` as with
`target.coolify.backup`. The other rules do not change; their messages name the
host of the manifest. `check` stays offline.

## Consequences

- Coolify users change nothing: same manifest, files, output and exit codes.
- Commands get their target from one place, which reads the manifest (#162).
  Nothing else chooses a host.
- The type of `target` becomes a union, so code that reads `target.coolify`
  must first check the host. #162 does this before any Dokploy code.
- The two backup blocks have different retention fields. A user who moves from
  one host to the other has to choose a new value.
- The user has to look up a destination id once.
- The generated Compose file belongs to one host: changing the host means
  running `plan` again and committing.
- Anyone who can attach a domain in Dokploy can still take the hostname after a
  deploy. `status --drift` does not detect it.

## To confirm while implementing

Not covered by the spike:

- a Let's Encrypt certificate and Dokploy's restore screen. Both were checked in
  the 0.5 dogfood (#167).

#163 implements the application, #164 Postgres and backups, #165 crons and
drift, #166 the generated files, rules and docs.
