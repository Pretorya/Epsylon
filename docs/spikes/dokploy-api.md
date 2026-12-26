# Spike: Dokploy API for a Compose application

For server selection and access errors, see the [remote placement follow-up](dokploy-remote-servers.md).

| | |
| --- | --- |
| **Date** | 2026-12-16 |
| **Status** | Go: Dokploy covers what `deploy` and `status` need, with the limits below |
| **Issue** | [#160](https://github.com/Pretorya/Epsylon/issues/160) |
| **Feeds** | [#161](https://github.com/Pretorya/Epsylon/issues/161) (ADR-0012), [#163](https://github.com/Pretorya/Epsylon/issues/163), [#164](https://github.com/Pretorya/Epsylon/issues/164), [#165](https://github.com/Pretorya/Epsylon/issues/165) |

Sources: the Dokploy repository at tag `v0.31.12`, and calls on a self-hosted
Dokploy `v0.31.12` run for this spike inside one local `docker:28-dind`
container (Swarm, Traefik 3.8), deleted at the end. The app was the dogfood
app, branch `dogfood-0.4`. Lines marked "source" were read and not run.

Dokploy Cloud is out of scope for 0.5. One empty project was created on a Cloud
account and deleted before that was clear.

## Calls

REST under `/api`, one route per procedure, such as `POST /api/compose.create`
and `GET /api/compose.one?composeId=…`. The key goes in the `x-api-key`
header.

| `deploy` needs | Dokploy |
| --- | --- |
| A place for the app | `project.create`, which also creates a `production` environment; services take an `environmentId` |
| Create the app | `compose.create` (`composeType: docker-compose`, `sourceType: git`) |
| Git source | `compose.update`: `customGitUrl`, `customGitBranch`, `customGitSSHKeyId`, `composePath` |
| Variables | `compose.saveEnvironment` |
| Domain | `domain.create` with `composeId` and `serviceName` |
| Deploy | `compose.deploy` |
| Deployment status | `deployment.allByCompose`: `running`, `done`, `error`, `cancelled` |
| Postgres | `postgres.create`, then `postgres.deploy` |
| Backup | `backup.create`, `backup.update` |
| Crons | `schedule.create`, `schedule.update`, `schedule.delete`, `schedule.list` |

`appName` gets a random six-character suffix on create. Read it back from the
response: it is the Compose project name and the database hostname.

On a Dokploy that only deploys to remote servers (Dokploy Cloud, or the
`remoteServersOnly` setting), `compose.create` and `postgres.create` need a
`serverId`. Without one they answer `UNAUTHORIZED`, as a bad key does (seen on
the Cloud account). `deploy` should not report that as a wrong key.

A wrong key answers `401`, an unknown id `404`, an invalid body `400` with the
fields in `data.zodError`. `GET /api/settings.isCloud` tells Cloud apart.

## Findings that shape the design

### Build context

Dokploy runs `docker compose -p <appName> --env-file .epsylon/.env -f
.epsylon/docker-compose.yml up -d --build --remove-orphans` from the clone's
root. With no `--project-directory`, Compose resolves paths from the directory
of the file, `.epsylon/`. The generated `context: .` is written for Coolify,
whose project directory is the repository root. On Dokploy it fails:
`lstat …/code/.epsylon/.epsylon: no such file or directory`. Two ways out:

- generate `context: ..` when the host is Dokploy (checked: the app builds and
  starts, with its Valkey service);
- keep the file and set the `command` field, which replaces the whole command,
  with `--project-directory .`. Epsylon then owns flags Dokploy would
  otherwise maintain.

The first is simpler.

Dokploy writes the variables to `.epsylon/.env` inside the clone, so
`COPY . .` takes that file into the builder stage. The final image does not
have it, but the build cache does. A `.dockerignore` entry for
`.epsylon/.env` would keep it out.

### Variables are one text

`env` is a single dotenv text. `saveEnvironment` replaces all of it, so
`deploy` must read the current text (`compose.one`), merge its own names and
write the result, or it deletes what the user added. The read returns every
value: they pass through the process and must never be printed.

`compose.one` returns the text byte for byte, comments included. A variable
added by hand survived a merge and a deploy.

Dokploy parses the text with dotenv, then writes `.epsylon/.env`. Values with a
lone `$`, `#`, a backslash, `'`, `"` or both quotes (in backticks) reached the
container intact. **`${NAME}` did not**: Compose expanded `${HOME}` to `/root`
and `${NOPE}` to nothing. Dokploy's escaping leaves no way to write it
literally (source), so `deploy` should refuse such a value, by name.
`${{project.X}}` and `${{vault.X}}` are Dokploy's own references.

### A deployment has no id at first

`compose.deploy` answers `Deployment queued` and a `composeId`. The deployment
row appears when the job starts, so `--wait` has to find it.

The `title` sent to `compose.deploy` does not identify it: **for a git source,
Dokploy replaces the title with the commit message** once the job has run.
What works: list the deployment ids before the call, take the new one, then
follow that id. Two deploys started together could be confused. Dokploy keeps
the last ten deployments (source).

A failed clone, build or Compose file ends as `error`, with `errorMessage:
null`; the reason is in `deployment.readLogs`. After a failed clone, the
running containers stayed up.

`done` comes before the app answers: Traefik returned `404` for about a second
afterwards. `--wait` must keep requesting the URL, as it does today.

### Domains

- `domain.create` defaults to `https: false` and `certificateType: none`:
  send `https: true`, `certificateType: letsencrypt`, `port: 3000`.
- Compose domains are Traefik labels written at deployment: a new domain
  answered `404` until the next deploy.
- With `https: true`, `http://` redirects to `https://` with a `301`.
- **Nothing refuses a hostname that another service uses.** The second service
  answered `200` on create, `certificateConflicts: []`, and once deployed it
  received all the requests. Coolify answers `409` there, and
  `--take-over-domain` relies on it.
- A domain on a service that is not in the Compose file is accepted, then
  fails the next deployment.

### Postgres

- `postgres.create` takes the name, user, password and image. The default is
  `postgres:18`: send `postgres:16-alpine`.
- The database is private while `externalPort` is null.
- It joins `dokploy-network`, and so does a Compose service that has a domain.
  The host in `DATABASE_URL` is the database's `appName`. Every service of
  the instance that joins this network can reach the port.
- Checked: the app created a table and wrote to it through that URL.
- `postgres.one` returns the password, so it must be dropped when read.

### Backups

- `keepLatestCount` is a number of files. There is no retention in days:
  `retentionDays: 7` equals seven files only for a daily schedule.
- With `keepLatestCount: 2`, the third run deleted the first file.
- **`destination.all` returns the S3 secret key in clear**, and so does
  `destination.one` (source). `postgres.one` returns its backups with their
  destination and leaves the keys out. If the manifest names the destination
  by id, Epsylon never has to call `destination.*`.
- `backup.create` answers `400 Destination not found` for a wrong id.
- `backup.update` wants every field, `metadata` and `serviceName` included (both
  can be `null`), or it answers `400` (#164).
- The dump is `pg_dump -Fc | gzip`, at
  `<prefix>/<database appName>/<backup appName>-<timestamp>.sql.gz`.
- Each run is a deployment: `deployment.allByType` with `type: backup`. It
  has a status and no size. With S3 down it ended as `error`, and the message
  did not contain the key.
- **Restore is not in the REST API**: `restoreBackupWithLogs` is disabled for
  OpenAPI. `MIGRATION.md` has to describe the Dokploy screen, or
  `gunzip | pg_restore` in the container (checked: 42 rows, 32 after a delete,
  42 again).
- A backup schedule has no time zone field: it runs in the time zone of the
  Dokploy process (source).

### Scheduled tasks

- A schedule takes `composeId`, `serviceName`, `cronExpression`, `timezone`
  (UTC when empty, as on Vercel) and `command`.
- The `wget` command used on Coolify works as is, run by hand and by the
  schedule.
- `shellType` defaults to `bash`, which the generated Alpine image does not
  have: the run fails. Send `sh`.
- The log holds `$CRON_SECRET` as written, not its value.
- A `404` from the route ends the run as `error`.
- An invalid `cronExpression` is accepted with `200`: check it before the
  call.
- `schedule.list` returns each schedule with its runs, `command` included.
- No timeout field, and no automatic disabling after failures (source).

### Private repositories

`sshKey.create` with a key pair, then `customGitSSHKeyId` on the application
and an `ssh://git@host:22/…` URL: the clone works. `sshKey.all` lists keys
without the private part. `sshKey.create` needs the `organizationId`.

## Points for ADR-0012

1. Build context: generate `context: ..` for Dokploy, and ignore
   `.epsylon/.env` in the build.
2. Variables: read, merge, write; refuse a value with `${NAME}`.
3. Retention: a count for Dokploy, or a conversion from `retentionDays` that
   is refused unless the schedule is daily.
4. The S3 destination is named by id; never call `destination.*`.
5. Domain conflicts: Dokploy does not detect them, and the other site goes
   down. Search the instance's domains before attaching one.
6. Deployments are followed by id, found by comparing lists.
7. Dokploy Cloud: refuse it with a clear message.

## Not checked

- A certificate from Let's Encrypt: the runs used `certificateType: none` and
  Traefik's own certificate.
- A provider's S3: an `rclone serve s3` container stood in for it.
- The restore screen. A backup started by its schedule was checked later, in
  #164.
- A remote server added to a self-hosted Dokploy (`serverId`).
- An API key with limited permissions: the key was the owner's.
