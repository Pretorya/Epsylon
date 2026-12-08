# ADR-0009: Vercel crons as Coolify scheduled tasks

| | |
| --- | --- |
| **Status** | Accepted |
| **Date** | 2026-12-08 |
| **Depends on** | [ADR-0001](./0001-canonical-architecture-and-stack.md), [ADR-0004](./0004-manifest-v1-and-init.md), [ADR-0006](./0006-deploy-packaging-and-governance.md) |
| **Spike** | [coolify-scheduled-tasks.md](../spikes/coolify-scheduled-tasks.md) (#111) |

## Context

`init` copies the crons of `vercel.json` into `vercel.crons` (`path`,
`schedule`). Nothing runs them after the move: `MIGRATION.md` tells the user to
schedule an external job. On Vercel, a cron is a `GET <path>` on the production
deployment, on a five-field schedule in UTC, with
`Authorization: Bearer <CRON_SECRET>` when that variable exists.

Coolify 4.7 has scheduled tasks on applications: a shell command run with
`docker exec` in one container of the application, on a cron `frequency`. The
spike checked the API on a live instance. Its constraints:

- `command` and `name` longer than 255 characters fail with a bare `500`.
- The command's exit code decides `success` or `failed`; the output is not
  returned by the API.
- A Compose application with more than one running container needs
  `container` set to the service name, or every run fails.
- `frequency` is evaluated in the server's `server_timezone`.
- Create and list responses embed the whole application object.

## Decision

### One task per cron, managed by `deploy`

For each entry of `vercel.crons`, `deploy` keeps one scheduled task on the
application:

| Field | Value |
| --- | --- |
| `name` | `epsylon cron <path>` |
| `frequency` | The Vercel `schedule`, unchanged |
| `container` | `app`, the service name of the generated compose file |
| `command` | `wget -q -O /dev/null --header="Authorization: Bearer $CRON_SECRET" 'http://127.0.0.1:3000<path>'` |
| `timeout` | 300 seconds (Coolify's default) |
| `use_shell` | `true`, so `$CRON_SECRET` is read from the container's environment |

The generated image (`node:22-alpine`) ships busybox `wget`, which exits
non-zero on a 4xx or 5xx, so Coolify marks the run failed. The URL is quoted, so
a query string survives the shell. The secret value is never in the task.

### Which tasks are Epsylon's

A task belongs to Epsylon when its `name` starts with `epsylon cron `. Nothing
new is stored in `epsylon.yaml`; `schemaVersion` stays 1.

On every `deploy`, after the deployment has started:

1. List the application's tasks. Read only the task fields of each entry; never
   log or print the response body.
2. For each cron without a task, create one.
3. For each cron whose task differs in `frequency`, `command`, `container` or
   `timeout`, `PATCH` those fields. `enabled` is never changed: a task the user
   paused, or that Coolify disabled after repeated failures, stays that way.
4. Delete Epsylon tasks whose path is no longer in `vercel.crons`, and any
   second task with the same name.
5. Leave every other task alone.

An empty `vercel.crons` still runs steps 1 and 4, so removing the last cron
from `vercel.json` removes its task.

The sync runs after `POST /api/v1/deploy`: a task that fires during the build
calls the running container, as on Vercel. If the sync fails, `deploy` exits 1
with `DEPLOY_FAILED`, says that deployment `<id>` started and that the tasks
were not synced, and the next `deploy` finishes the sync. Writes are not
retried (#118).

### Checks before any call

`deploy` stops with `DEPLOY_PREREQUISITE`, before creating or updating
anything, when a cron:

- has a `schedule` that is not five space-separated fields (Vercel's own rule;
  Coolify would also accept `@daily`);
- has a `path` that does not start with `/`, or contains a quote, a backslash,
  whitespace or a control character;
- gives a `command` longer than 255 characters (Coolify would answer a bare
  `500`). The message names the path.

### `CRON_SECRET`

When `vercel.crons` is not empty, `init` declares `CRON_SECRET` with
`secret: true, required: false`. `deploy` then sends it when it is set, like
any other variable. A route that does not check the header keeps working.

A manifest written before this change does not have it; `MIGRATION.md` says to
add it when the routes check the header.

### Time zone

`deploy` reads the `server_timezone` of the server the application runs on.
When it is not `UTC`, the command warns on stderr (and in `--json`
`data.crons.warnings`) that the schedules run in that zone instead of UTC. It
does not convert the expressions: a conversion cannot express every schedule
and would hide the difference.

### Output

- `deploy --json` adds `data.crons`: `tasks` (`path`, `schedule`, `taskUuid`,
  `action`: `created`, `updated`, `unchanged` or `deleted`) and `warnings`.
- The human output prints one line per created, updated or deleted task.
- `status` lists Epsylon's tasks with `enabled`, `consecutive_failures`,
  `disabled_reason`, and the status of the last run from
  `GET …/scheduled-tasks/{uuid}/executions`.
- `MIGRATION.md` says that `deploy` creates the tasks, instead of asking for
  an external job.

### Errors

| Situation | Epsylon |
| --- | --- |
| Invalid schedule, path or command length | `DEPLOY_PREREQUISITE` before any call |
| `422` on create or update | `DEPLOY_FAILED` with Coolify's field message |
| `403` on an enabled task (token without `deploy`) | `DEPLOY_PREREQUISITE`: the token needs the `deploy` ability, which `POST /api/v1/deploy` already uses; #113 adds the token abilities to `docs/deploy.md` |
| Sync fails after the deployment started | `DEPLOY_FAILED` naming the deployment; rerun `deploy` |

## Consequences

- A migrated app keeps its crons without a second scheduler, and the user can
  see, pause and run them from the Coolify UI.
- Tasks created by hand are safe; renaming an Epsylon task in the UI makes it
  the user's, and `deploy` creates a new one beside it.
- Runs depend on `wget` in the image. A user who replaces the generated
  Dockerfile with an image without it gets failing runs; `docs/deploy.md` says
  so.
- With a second running service (the generated Postgres), `container: app` is
  required; the 0.3 dogfood checks it live (#119).
- The run output stays in Coolify; Epsylon reports only the status.
- #113 implements this ADR.
