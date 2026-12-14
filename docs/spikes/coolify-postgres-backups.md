# Spike: Coolify scheduled Postgres backups and S3 destinations

| | |
| --- | --- |
| **Date** | 2026-12-09 |
| **Status** | Go: Postgres as a standalone Coolify database, backed up by Coolify to S3. Chosen on 2026-12-09 for ADR-0011 |
| **Issue** | [#137](https://github.com/Pretorya/Epsylon/issues/137) |
| **Feeds** | [#138](https://github.com/Pretorya/Epsylon/issues/138) (ADR-0011), [#139](https://github.com/Pretorya/Epsylon/issues/139), [#140](https://github.com/Pretorya/Epsylon/issues/140) |

Sources: Coolify `openapi.json`, `app/Jobs/DatabaseBackupJob.php`,
`app/Jobs/VolumeBackupJob.php`, `app/Http/Controllers/Api/VolumeBackupsController.php`
and `bootstrap/helpers/parsers.php` at tag `v4.7.10`, and calls on a live
Coolify 4.7.10 (one server, `localhost`). Each run created its own resources,
named `epsylon-spike-*`, and deleted them at the end; the instance was left
with the dogfood application only.

Today `deploy` creates one Docker Compose application. When `init` detects
Postgres, `plan` puts a `postgres:16-alpine` service with a named volume
(`postgres-data`) in the same Compose file. The `backups-eu` rule only reads
`compliance.backup.destinationRegion`, which the user declares.

## Two kinds of backup in Coolify

| | Database backup | Volume backup |
| --- | --- | --- |
| Routes | `/databases/{uuid}/backups` | `PUT /applications/{uuid}/storages/{storage_uuid}/backups`, `…/backups/run` |
| Applies to | A standalone database resource, or a database inside a Coolify *Service* | Any persistent volume or directory of an application, database or service |
| What it does | `pg_dump --format=custom` of the chosen databases (or `pg_dumpall`) in the database container | `tar` of the whole volume, from a helper container |
| Consistent for Postgres | Yes | Only with `stop_during_backup: true`, which stops every container using the volume (Postgres) for the duration of the archive |
| Destinations | Local disk, and S3, SFTP, FTPS or WebDAV storages | Same |
| Run results through the API | `GET …/backups/{uuid}/executions`: `status`, `filename`, `size`, `created_at`, `message` (redacted, `null` without `read:sensitive`) | None: no route lists volume backup executions |
| Restore through the API | `POST /databases/{uuid}/imports`, from a file on the server, an S3 path or an upload; status at `GET …/imports/{id}` | None |
| Missing-backup alerts | `missing_backup_notification_days` | Same |

`DatabaseBackupJob` accepts `StandalonePostgresql` and `ServiceDatabase`
only. The application built from the generated Compose file is neither, so the
database backup routes cannot reach its Postgres service.

## Live findings

### A. Postgres inside the Compose application (today's layout)

On a throwaway Compose application from the dogfood repository
(`dogfood-0.3` branch: `app` plus `postgres` with the `postgres-data` volume):

- `GET /applications/{uuid}/storages` is **empty after create** and lists
  `{uuid}_postgres-data` (mount `/var/lib/postgresql/data`) only **after the
  first deployment**: Coolify registers Compose named volumes when it parses
  the file for a deployment. `deploy` would have to set the backup after the
  deployment, like the cron tasks (ADR-0009).
- `PUT …/storages/{storage_uuid}/backups` with `frequency`, `save_s3: false`,
  `stop_during_backup: true`, `retention_amount_locally` answered `201` with
  the schedule (`uuid`, `storage_type: persistent`, retention fields,
  `timeout: null`). A second `PUT` replaces it: one schedule per storage.
- `save_s3: true` without a destination answers `422`
  (`s3_storage_uuid: Select a usable S3 storage owned by your team.`).
- `POST …/backups/run` answered `200 Storage backup queued.` Nothing in the
  API then says whether it succeeded: the storage object has no backup or
  execution field, and there is no executions route.
- A schedule with `stop_during_backup` needs a token with the `deploy`
  ability (`403` otherwise).

### B. Standalone Postgres database resource

On a throwaway `POST /databases/postgresql` (`postgres:16-alpine`, a public
port opened for the test only, random password):

1. 42 rows inserted.
2. `POST /databases/{uuid}/backups` with `frequency: "0 3 * * *"`,
   `save_s3: false`, `backup_now: true`,
   `database_backup_retention_amount_locally: 3` answered `201`. Coolify
   filled `databases_to_backup: epsylon` (from `postgres_db`),
   `dump_all: false`, `timeout: 3600`.
3. Six seconds later, `GET …/executions` returned `status: success`,
   `size: 1776`, and the dump path on the server
   (`/data/coolify/backups/databases/<team>/<name>-<uuid>/pg-dump-epsylon-<ts>-<execution>.dmp`).
4. 10 rows deleted (32 left).
5. `POST /databases/{uuid}/imports` with `source: server`, the dump path and
   `replace_existing: true` answered `202` with a status URL; four seconds
   later the import was `finished`, `exit_code: 0`.
6. **42 rows again.**

`backup_now` and every import source need the `deploy` ability.

### C. S3, and an application wired to the standalone database

One run, every resource deleted at the end. An S3 server
(`rclone serve s3`, run as a Coolify *Service* on a public port; the MinIO
images are no longer published) stood in for a provider's bucket:

1. `POST /s3-storages` (`type: s3`, `endpoint`, `bucket`, `region:
   eu-west-3`, `key`, `secret`, `use_path_style_endpoint: true`) answered
   `201` even before the endpoint was up. `POST /s3-storages/{uuid}/validate`
   then answered `200` with `valid: false` and the connection error, and
   `valid: true` once the server listened. `GET /s3-storages/{uuid}` returns
   `region`, `is_usable`, `type`, `endpoint`, `bucket`; never the secret.
2. `POST /databases/postgresql` with `is_public: false`. The create response
   holds the `uuid` only, and `GET /databases/{uuid}` does not return
   `internal_db_url` to a token without `read:sensitive`. The caller has to
   build the URL: `postgres://<user>:<password>@<database uuid>:5432/<db>`,
   with the password it chose.
3. Seeded through the API, no shell: `POST /databases/{uuid}/imports/uploads`
   (multipart: `upload_id`, a fresh UUID, and `file`, here `seed.sql`)
   answered `201`; `POST …/imports` with `source: upload` and that
   `upload_id` finished with `exit_code: 0`.
4. A Compose application from the dogfood repository, created with
   `connect_to_docker_network: true` and `DATABASE_URL` set to the URL of
   step 2. Its `/epsylon-db` route answered **42 rows**: the application
   reaches the database on its uuid through the destination network.
5. `POST …/backups` with `save_s3: true`, `s3_storage_uuid`,
   `disable_local_backup: true`, `backup_now: true`: execution `success`,
   `size: 1776`. The S3 object key is the local `filename` without its
   leading `/` (from `DatabaseBackupJob`).
6. 10 rows deleted (an uploaded `DELETE` statement): the route answered
   **32**.
7. `POST …/imports` with `source: s3`, `s3_storage_uuid`, `path` set to that
   key and `replace_existing: true`: `finished`, `exit_code: 0`, and the
   route answered **42** again.

`GET /s3-storages` lists the team's storages. A backup can go to several
storages at once (`s3_storage_uuids`).

The `region` of a storage is free text set by whoever created it (S3 region
names such as `eu-west-3`, `fr-par`, or a provider's own). It says where the
bucket is only as far as the user's word goes.

## Restore

- **Standalone database:** `POST /databases/{uuid}/imports` from the local
  dump (`source: server`), from S3 (`source: s3`, `s3_storage_uuid`, `path`)
  or from an upload. All three checked live (B, C).
- **Compose volume:** no route. The archive is a `tar` of `PGDATA`; restoring
  it means stopping Postgres, emptying the volume and extracting the archive
  on the server, with the same Postgres major version. `MIGRATION.md` would
  have to give shell steps that Epsylon cannot check.

## Wiring a standalone database to the Compose application

Checked live (C.4). An application with `connect_to_docker_network: true`
joins the destination's Docker network (`parsers.php` adds it as an external
network to every service), where standalone databases run; the database
answers on its `uuid` as hostname. `internal_db_url` is not readable with the
read, write and deploy abilities, so the URL is built by the caller. The
`database-not-public` rule holds as long as `is_public` stays `false`.

## Recommendation for ADR-0011

**Move Postgres out of the generated Compose file into a standalone Coolify
Postgres resource that `deploy` creates and keeps, and let Coolify back it
up.** Chosen on 2026-12-09. It is the only layout where Coolify:

- takes a consistent dump without stopping the database;
- reports each run (`success` or `failed`, size, file) through the API, so
  `status` can show the last backup and `check` can rely on more than a
  declaration (#140);
- restores through the API, which `MIGRATION.md` can describe and the 0.4
  dogfood can check (#144).

What it costs, for the ADR to settle:

- `plan` no longer writes the `postgres` service and volume; `deploy` creates
  the database (`is_public: false`), connects the application to the
  destination network and passes `DATABASE_URL` built from the internal URL.
  `applicationUuid` gets a sibling, for example
  `target.coolify.databaseUuid`, saved after the first `deploy`.
- Existing 0.3 applications have their data in the Compose volume. Moving it
  is a data copy: `pg_dump` in the old container, then an upload and an
  import into the new database (checked live in C.3 with a SQL file). That
  belongs in `MIGRATION.md` and needs a dogfood check.
- `docker compose up` on the generated file no longer brings a database for a
  local run; the generated file or `MIGRATION.md` must say how to run one.

The other layout, keeping Postgres in the Compose file with a volume backup
and `stop_during_backup`, means a short database outage on every run, no run
status, and a manual restore from a `tar` of `PGDATA`. It is acceptable only
as a fallback for users who refuse a second Coolify resource.

**Ownership.** Either way, a backup belongs to Epsylon the same way a cron
task does: it hangs off a resource Epsylon created, and `deploy` creates,
updates and deletes only that one schedule. S3 storages are never created by
Epsylon (their secret would have to pass through it): the user creates one in
Coolify and names it in the manifest by `uuid` or name; `deploy` checks that
it exists and is usable.

## Not checked

- A provider's S3 (Scaleway, OVHcloud, Exoscale…): the run used an S3
  server on the Coolify host. Coolify's client is the same.
- Large dumps and the 10 GiB upload limit (`StartDatabaseImport::MAX_BYTES`).
- Backups of a database inside a Coolify *Service* (not a layout Epsylon
  uses).
- Behaviour when the server is in a time zone other than UTC (same rule as
  scheduled tasks: `frequency` runs in `server_timezone`).
