# Coolify 0.4 dogfood runbook (issue #144)

Live checks for what 0.4 adds, run on Coolify 4.7.10: `init --update` on a
0.3 project, the move to a standalone Postgres (ADR-0011), a backup to S3 and
its restore, the Valkey service for `@vercel/kv`, object storage for
`@vercel/blob`, and `status --drift`.

There is no script this time: the steps below are the ones that were run.
They use the dogfood app's `dogfood-0.3` and `dogfood-0.4` branches.

## Before you start

- `~/.epsylon-coolify.env` sets the Coolify variables. **`COOLIFY_URL` must be
  `https://`**: over `http://` the token and every secret cross the network in
  clear text, and `deploy` warns about it.
- A bucket at an EU provider, added in Coolify (Storages) and validated. Use a
  bucket and a key of their own for backups.
- Keep values in an ignored dotenv file. Nothing here prints one.

```bash
set -a; source ~/.epsylon-coolify.env; set +a
export COOLIFY_DOMAIN=<test hostname>   # never the hostname of a real app
export EPSYLON_GIT_REPOSITORY=https://github.com/Pretorya/epsylon-dogfood-app
```

`epsylon` below is the build under test: `node <clone>/dist/cli.js`, after
`pnpm build`.

## 1. Lifecycle (`pnpm test:coolify`)

```bash
EPSYLON_INTEGRATION_DOMAIN=itest.<ip-with-dashes>.sslip.io pnpm test:coolify
```

Expected: 3 tests passed. Since 0.4 it also creates a database and a backup
schedule. Everything it creates is deleted at the end, so the token needs the
`delete` permission; without it, the test stops before creating anything.

## 2. Start from a 0.3 deployment

On `dogfood-0.3`, whose Compose file still has Postgres:

```bash
EPSYLON_GIT_BRANCH=dogfood-0.3 npx epsylon@0.3.0 deploy --env-file <0.3 env file> --wait
```

Create rows: call `/api/epsylon-cron` 42 times with
`Authorization: Bearer $CRON_SECRET`. `/epsylon-db` must answer
`"cronRuns":42`.

## 3. Upgrade the manifest

On a `dogfood-0.4` branch that adds `KV_URL` to `.env.example` and a route
using `REDIS_URL`:

```bash
epsylon init --update --dry-run
epsylon init --update
epsylon plan
```

Expected: `applicationUuid` is kept, `KV_URL` and `REDIS_URL` are added, the
Compose file has a `kv` service and no `postgres`, and `MIGRATION.md` has
"Move Postgres out of the Compose file".

## 4. Move Postgres

Follow that section of `MIGRATION.md`. Checks on the way:

- `epsylon deploy` without `--create-database` stops and names the section;
- right after `--create-database`, `/epsylon-db` answers `"cronRuns":-1`: the
  app is on the new, empty database;
- after the import, it answers `"cronRuns":42`.

`/epsylon-kv` must count up on each call.

## 5. Drift

```bash
epsylon status --drift --strict   # none, exit 0
```

Delete `EPSYLON_CHECK` from the application in Coolify, then run it again:
`variable-missing`, exit 1. After `epsylon deploy --env-file <env file>`, there
is no difference and it exits 0.

## 6. Back up to S3 and restore

Add the block to `epsylon.yaml`, then deploy:

```yaml
target:
  coolify:
    backup:
      storage: <Coolify S3 storage name>
      schedule: 0 3 * * *
      retentionDays: 7
compliance:
  backup:
    destinationRegion: <bucket region, such as fr-par>
```

1. `epsylon check`: `backups-eu` passes with evidence `mixed`.
2. Run the backup now, from the database's Backups page in Coolify.
   `epsylon status` must say `last run success`.
3. `GET` the dump's public URL without credentials: it must answer 403.
4. Delete 10 rows. `/epsylon-db` answers `"cronRuns":32`.
5. Follow "Restore a backup" in `MIGRATION.md`. It answers `"cronRuns":42`.

## 7. Object storage

`lib/epsylon-blob.ts` is the `put()` of `MIGRATION.md`, copied as is. With the
`S3_*` variables set, `/epsylon-blob` uploads a file and must answer
`"publicStatus":200`.

## Results

Run from 10 to 14 December 2026.

| Check | Result |
| --- | --- |
| 1. `pnpm test:coolify` | 3/3 on 10 December, before the fixes of #154. Not rerun since: the token used later has no `delete` permission |
| 3. `init --update` on a 0.3 manifest | Pass |
| 4. Move to the standalone database | Pass, 42 rows before and after |
| 4. Valkey | Pass |
| 5. `status --drift --strict` | Failed first, pass after the fix in #154 |
| 6. Backup to Scaleway (fr-par) and restore | Pass, 42 → 32 → 42 rows, anonymous read 403 |
| 7. `put()` on Scaleway | Pass, once the ACL was added to `MIGRATION.md` (#154) |

Found and fixed in #154: preview copies of variables hid a deleted one from
`status --drift`; the Postgres move needed a shell on the server;
`init --update` did not add `compliance.objectStorage`; the object storage
example left files private, while the copy script made every file public.

Not covered:

- a backup started by its schedule: the one above was started by hand;
- `copy-blobs.mts`, for lack of a real Vercel Blob store. Only its syntax was
  checked;
- dumps larger than a few kilobytes.

## Clean up

In Coolify, delete the test application, its database, the dump task, the old
`postgres-data` volume and the test storage. Deleting the application does not
delete the database. Delete the dumps and test files from the bucket.
