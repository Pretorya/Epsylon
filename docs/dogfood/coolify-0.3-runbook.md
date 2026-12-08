# Coolify 0.3 dogfood runbook (issue #119)

Live checks for what 0.3 adds: `vercel.json` routing through
`.epsylon/vercel-routing.mjs`, Vercel crons as Coolify scheduled tasks (with a
second container, Postgres), `deploy --env-file`, the Postgres copy steps of
`MIGRATION.md`, the cutover checklist, and `status --probe`. Secrets stay in
`~/.epsylon-coolify.env` or are generated for the run; the scripts never print
them.

Run everything from a clone of Epsylon on `dev`, after `pnpm install`.

## 1. Lifecycle (`pnpm test:coolify`)

Same as 0.2; it now also creates and updates one scheduled task.

```bash
set -a; source ~/.epsylon-coolify.env; set +a
EPSYLON_INTEGRATION_DOMAIN=itest.<ip-with-dashes>.sslip.io pnpm test:coolify
```

Expected: 2 tests passed. The application it creates is deleted at the end.

## 2. Migration path

[`scripts/dogfood-migration-check.mjs`](../../scripts/dogfood-migration-check.mjs)
on `~/epsylon-dogfood-app` (already prepared for 0.2).

```bash
node scripts/dogfood-migration-check.mjs prepare --app ~/epsylon-dogfood-app
git -C ~/epsylon-dogfood-app push -u origin dogfood-0.3
node scripts/dogfood-migration-check.mjs run --app ~/epsylon-dogfood-app \
  --domain migrate.<ip-with-dashes>.sslip.io --ssh root@<server>
```

`prepare` works on a `dogfood-0.3` branch, so `main` and the 0.2 application
keep running. It adds:

- `vercel.json`: a redirect (`/epsylon-old` → `/epsylon-check`, 307), a header
  (`x-epsylon-dogfood`), a rewrite (`/epsylon-alias`), and a yearly cron on
  `/api/epsylon-cron`;
- `next.config.ts` importing `.epsylon/vercel-routing.mjs`;
- `pg`, `/api/epsylon-cron` (records a run in Postgres when the
  `Authorization: Bearer $CRON_SECRET` header matches, 401 otherwise) and
  `/epsylon-db` (row counts);
- then `init --force` (Postgres, the cron, the routing and `CRON_SECRET` are
  detected), `plan`, and a commit.

`run` creates a **new** application on `--domain` (never `COOLIFY_DOMAIN`),
with generated `POSTGRES_PASSWORD`, `DATABASE_URL` and `CRON_SECRET` passed
through `deploy --env-file` (a 0600 file outside the repository, deleted at the
end). It deploys twice and checks:

- `MIGRATION.md` has the `pg_restore` step and the cutover checklist; `plan`
  wrote `vercel-routing.mjs`;
- each deploy: `--wait` saw it finish, `--env-file` supplied every value, no
  secret in the output, the cron task `created` then `unchanged`, no time zone
  warning;
- the header, the 307 redirect and the rewrite answer as on Vercel;
- **data** (with `--ssh`): a local Postgres seeded with 42 rows is copied with
  the `MIGRATION.md` commands (`pg_dump` → `scp` → `pg_restore` in the
  `postgres-<uuid>` container), the app reads 42 rows, and they survive the
  second deploy;
- **cron**: the task runs in the `app` container although the application has
  two; run on demand through the API it succeeds and the route records the run;
- `status --probe` says the hostname is ready, and `status` lists the cron with
  its last run `success`.

Expected: `All checks passed.` The application is left in place: delete it in
Coolify afterwards.

**`--ssh`** needs SSH access to the Coolify server as a user that can run
`docker` (`ssh root@<server> true` must work without a password). Without it
the data copy is reported as `skip` and the rest still runs; copy the data by
hand with `MIGRATION.md` to check that step.

Rehearsed locally before the live run: the prepared app built with
`docker compose`, and in the `app` container the exact task command returned 0
with the right secret and 1 (`401`) with a wrong one; the redirect answered 307.

## 3. Record and release

Paste the outputs of steps 1 and 2 into #119. Then follow the 0.2 promotion
pattern ([release 0.2.0](../release/0.2.0.md)): release prep PR into `dev`
(version 0.3.0, CHANGELOG, `docs/release/0.3.0.md`), `dev` → `staging` →
`main`, tag `v0.3.0`, `npm publish`, GitHub release, `main` back into `dev`.

Done for 0.3.0: [report in #119](https://github.com/Pretorya/Epsylon/issues/119#issuecomment-7523918654),
[release 0.3.0](../release/0.3.0.md).
