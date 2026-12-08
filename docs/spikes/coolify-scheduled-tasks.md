# Spike: Coolify scheduled tasks for Vercel crons

| | |
| --- | --- |
| **Date** | 2026-12-08 |
| **Status** | Go: one Coolify scheduled task per Vercel cron, running `wget` in the `app` container |
| **Issue** | [#111](https://github.com/Pretorya/Epsylon/issues/111) |
| **Feeds** | [#112](https://github.com/Pretorya/Epsylon/issues/112) (ADR-0009), [#113](https://github.com/Pretorya/Epsylon/issues/113) |

Sources: Coolify `openapi.json` and `app/Jobs/ScheduledTaskJob.php` at tag
`v4.7.10`, and calls on a live Coolify 4.7.10 (one server, `server_timezone`
UTC) against the dogfood application, a Compose application with one service.
Every task created for the spike was deleted.

Today `init` copies `vercel.json` crons into `vercel.crons` (`path`,
`schedule`) and `MIGRATION.md` tells the user to schedule an external job.

## What Vercel does

Vercel sends `GET <path>` to the production deployment on the schedule, a
five-field cron expression in UTC. When the project has a `CRON_SECRET`
variable, the request carries `Authorization: Bearer <CRON_SECRET>`, and the
route is expected to check it.

## The API

| Route | Use |
| --- | --- |
| `GET /applications/{uuid}/scheduled-tasks` | List the tasks of an application |
| `POST /applications/{uuid}/scheduled-tasks` | Create: `name`, `command`, `frequency` required; `container`, `timeout` (default 300, max 36000), `use_shell` (default true), `enabled` (default true) |
| `PATCH /applications/{uuid}/scheduled-tasks/{task_uuid}` | Update the same fields |
| `DELETE /applications/{uuid}/scheduled-tasks/{task_uuid}` | Delete |
| `POST …/{task_uuid}/execute` | Queue one run now. Needs the `deploy` ability, like an enabled task |
| `GET …/{task_uuid}/executions` | Runs: `status` (`success`, `failed`, `running`; `skipped` in the source), `duration`, `started_at`, `finished_at` |

A task object has `uuid`, `name`, `command`, `frequency`, `container`,
`timeout`, `use_shell`, `enabled`, `consecutive_failures`, `failing_since`,
`disabled_reason`. Create and list responses embed the whole application
object, so a client must read only the task fields and never log the body.

## Live findings

| Check | Result |
| --- | --- |
| `frequency` `0 5 * * *`, `*/5 * * * *`, `0 5 * * 1-5`, `0 0 1 */2 *` | Accepted |
| `frequency` `@daily`, `daily` | Accepted (Coolify extensions; Vercel does not use them) |
| `frequency` `bogus` | `422`, `frequency: Invalid cron expression or frequency format.` |
| `command` or `name` longer than 255 characters | **`500 Server Error`**, no validation message |
| Command exits 0 / exits 3 | Execution `success` / `failed` |
| `timeout: 2` on `sleep 10` | `failed` after 2.3 s |
| `wget -q -O /dev/null --header="Authorization: Bearer $CRON_SECRET" http://127.0.0.1:3000/<path>` in `app` | `success` on a 200 route, `failed` on a 404 route |
| Same with `node -e 'fetch(…)'` | Same results, 165 characters before the path |
| `$EPSYLON_CHECK` in the command | Expanded inside the container (`use_shell` runs `sh -c`) |
| Run output | Not returned by the API (`executions` has no `message`); Coolify keeps it for its UI and notifications |

## Which container runs the command

From `ScheduledTaskJob` (v4.7.10), for a Compose application:

- Coolify lists the application's running containers, named
  `<service>-<application uuid>-<suffix>`.
- With **one** container, the command runs there whatever `container` says.
  That is why a wrong name still ran on the dogfood app.
- With **more than one** (the app plus the generated `postgres` service),
  `container` must be the service name: `app` matches by the
  `app-<uuid>` prefix. An empty name fails with "More than one container
  exists", a wrong one with "No valid container was found".
- No running container: the run is `skipped`, which is not counted as a failure.

So `deploy` must always send `container: "app"`, the service name of the
generated compose file.

## Time zone

Coolify evaluates `frequency` in the server's `settings.server_timezone`
(`GET /servers/{uuid}`; `ScheduledJobManager::serverTimezone`). Vercel uses
UTC. When the server is not on UTC, the same expression runs at another hour.

## Recommendation for ADR-0009

1. **One task per cron.** `name` is `epsylon cron <path>`; `frequency` is the
   Vercel `schedule` unchanged; `container` is `app`; `timeout` 300.
2. **Command.** `wget -q -O /dev/null --header="Authorization: Bearer $CRON_SECRET" http://127.0.0.1:3000<path>`.
   It is 88 characters before the path, so a path up to about 165 characters
   fits in 255. The generated image is `node:22-alpine`, which ships busybox
   `wget`. `wget` exits non-zero on a 4xx or 5xx, so Coolify marks the run
   failed. The secret stays in the container environment, never in the task.
3. **`CRON_SECRET`.** When `vercel.crons` is not empty, `init` should declare
   `CRON_SECRET` as a secret variable so `deploy` sends it. A route that does
   not check it keeps working: the header is then just ignored.
4. **Own tasks.** On every deploy, list the tasks and touch only those whose
   name starts with `epsylon cron `: create the missing ones, `PATCH` the ones
   whose schedule or command changed, delete the ones whose path left
   `vercel.json`. Tasks created by hand are never touched. Nothing new goes in
   `epsylon.yaml`.
5. **Order.** Sync the tasks after the deployment starts. A task that fires
   during the build hits the old container, which is what Vercel does too.
6. **Refuse before calling Coolify** a command over 255 characters (it would
   be a bare `500`) and a schedule that is not five fields.
7. **Time zone.** Read `server_timezone`; when it is not `UTC`, warn that the
   schedules run in that zone (or convert, if the ADR prefers; a conversion
   cannot express every expression).
8. **`status`** lists the tasks with `enabled`, `consecutive_failures` and
   `disabled_reason`. The last run comes from `executions` (status only).

## Not checked

- A Compose application with two running services. The source is clear, and
  the 0.3 dogfood app (with Postgres) will check it live.
- Coolify's automatic disabling after repeated failures (`disabled_reason`).
- A token without the `deploy` ability creating an enabled task (`403` per the
  OpenAPI description).
