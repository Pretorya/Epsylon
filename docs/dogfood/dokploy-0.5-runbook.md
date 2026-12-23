# Dokploy 0.5 dogfood runbook (issue #167)

Live checks for what 0.5 adds: Dokploy as a second host (ADR-0012). It also
checks that Coolify still works, since 0.5 moved part of its code.

- **Part A** runs on the Coolify server.
- **Part B** runs on a Dokploy with a public address, for what a local one
  cannot show: a Let's Encrypt certificate, a provider's S3, the restore screen.

The steps use the dogfood app, branch `dogfood-0.4`. `epsylon` is the build
under test: `node <clone>/dist/cli.js`, after `pnpm build`.

## Part A: Coolify

`~/.epsylon-coolify.env` sets the Coolify variables, with an `https://` URL.

```bash
set -a; source ~/.epsylon-coolify.env; set +a
```

### A1. Lifecycle

```bash
EPSYLON_INTEGRATION_DOMAIN=itest.<ip-with-dashes>.sslip.io pnpm test:coolify
```

Expected: 3 tests passed. It creates and deletes its own resources, so the token
needs the `delete` permission; without it, the test stops before creating
anything.

### A2. A 0.4 manifest, unchanged

In the dogfood app, with the `epsylon.yaml` that 0.4 left:

1. `epsylon plan`, then `git status`: no change under `.epsylon/`.
2. `epsylon status --drift --strict`: note the result.
3. `epsylon deploy --env-file <env file> --wait`, then `git status`: no change in
   `epsylon.yaml`.
4. `epsylon status --drift --strict`: no difference, exit 0. `/epsylon-db` keeps
   its row count.

## Part B: Dokploy

### B0. A server

The simplest is a fresh server, deleted afterwards. Nothing below then needs to
be undone.

**On the Coolify server instead**, the two cannot run together: both want ports
80 and 443. This part was written from Dokploy's installer and **has not been run
yet**. Do it only if the server hosts nothing but tests.

1. Take a snapshot of the server at the provider. It is the only full way back:
   the installer switches Docker to Swarm mode.
2. Part A is done, and its applications may go offline.
3. Stop every container, and keep the list:

   ```bash
   docker ps --format '{{.Names}}' > ~/before-dokploy.txt
   xargs docker stop < ~/before-dokploy.txt
   ```

4. Install Dokploy (B1), then at once **turn off Daily Docker Cleanup** in Dokploy
   (Web Server): it could remove Coolify's stopped containers and its images.

To go back, delete the test application and database in Dokploy, remove what the
installer created, then start Coolify again:

```bash
docker service rm $(docker service ls -q)
systemctl disable --now dokploy-traefik.timer dokploy-traefik.service
docker rm -f dokploy-traefik
docker swarm leave --force
xargs docker start < ~/before-dokploy.txt
```

Then run step A2.4 again. If it fails, restore the snapshot.

### B1. Install

```bash
curl -fsSL https://dokploy.com/install.sh -o install.sh   # read it before running it
sudo DOKPLOY_VERSION=v0.31.12 bash install.sh
```

Port 3000 serves the dashboard over plain `http://`. Close it in the provider's
firewall and go through SSH until HTTPS works:

```bash
ssh -L 3000:localhost:3000 root@<server>
```

On `http://localhost:3000`:

1. create the administrator account;
2. give the dashboard a hostname with HTTPS (Web Server, Server Domain), such as
   `dokploy.<ip-with-dashes>.sslip.io`. `status --probe` needs it: it compares the
   application with the host of `DOKPLOY_URL`;
3. follow "Before the first deploy" of [deploy-dokploy.md](../deploy-dokploy.md).

`sslip.io` is shared by many people, so Let's Encrypt may refuse a certificate
for its rate limit. Use a hostname of your own in that case.

### B2. First deploy

```bash
export DOKPLOY_URL=https://dokploy.<ip-with-dashes>.sslip.io
export DOKPLOY_API_KEY=<key>
export DOKPLOY_DOMAIN=shop.<ip-with-dashes>.sslip.io
export EPSYLON_GIT_REPOSITORY=https://github.com/Pretorya/epsylon-dogfood-app
export EPSYLON_GIT_BRANCH=dogfood-0.5
```

On a `dogfood-0.5` branch made from `dogfood-0.4`, replace the `target` block of
`epsylon.yaml` with the one of [deploy-dokploy.md](../deploy-dokploy.md#order)
(`init --force` would lose `KV_URL`, which keeps the Valkey service). Then
`epsylon plan`, commit, push, and:

```bash
epsylon check
epsylon deploy --env-file <env file> --wait
epsylon status --probe
```

Expected: `ready`, with a certificate issued by Let's Encrypt. `/epsylon-kv`
counts up, and `/epsylon-db` answers.

### B3. Cron

Set the schedule of `/api/epsylon-cron` to `* * * * *` in `vercel.json`, then
`epsylon init --update`, push and deploy. `"cronRuns"` goes up each minute, and
`status` says `last run success`. Put the schedule back and deploy again.

### B4. Backup to a provider's S3, and restore

1. Add the bucket in Dokploy (S3 Destinations) and the `backup` block to
   `epsylon.yaml`, then deploy.
2. Call `/api/epsylon-cron` until `"cronRuns":42`, then run the backup from the
   Backups page of the database. `status` says `last run success`.
3. `GET` the dump without credentials: it must answer 403.
4. Delete 10 rows, then restore from the **Restore Backup** screen: 42 again.
5. Delete 10 rows, then follow the SSH steps of "Restore a backup" in
   `MIGRATION.md`: 42 again.

### B5. Drift

Delete `EPSYLON_CHECK` from the application in Dokploy.
`epsylon status --drift --strict` reports `variable-missing` and exits 1. After a
`deploy`, it finds nothing and exits 0.

### B6. Production hostname

Set `DOKPLOY_DOMAIN` to a hostname whose DNS does not point at the server yet, and
deploy without `--wait`. Point DNS at the server, then run
`epsylon status --probe <hostname>` until it says `ready`. Reload Traefik (Web
Server, Traefik, Reload) if the certificate stays untrusted.

## Results

Local runs, 16 December 2026, on a self-hosted Dokploy v0.31.12 inside a
container, deleted after each one:

| Check | Result |
| --- | --- |
| Private repository over SSH, `--wait`, redeploy, failed clone | Pass (#163) |
| Special characters, a multi-line value, a variable added by hand | Pass (#163) |
| Hostname already used, `--take-over-domain` | Pass (#163) |
| Valkey | Pass (#163) |
| Postgres, deleted `DATABASE_URL`, published port | Pass (#164) |
| Backup started by its schedule, `keepLast`, pause | Pass, after a fix to `backup.update` (#164). Local S3 server |
| Cron every minute, `status --drift --strict`, repair by `deploy` | Pass (#165) |
| Data copy and restore from `MIGRATION.md` | Pass (#166). A local command stood in for SSH |
| Coolify: files and output compared with the published 0.4.0, on six projects | Same, except the command help. No call to Coolify |

Public server, 23 December 2026: a fresh Ubuntu 24.04 (2 vCPU, 4 GB) with the
installer of B1, and the published dogfood branch.

| Check | Result |
| --- | --- |
| B2. First deploy, `--wait` | Pass, 1 min 07 s with the build |
| B2. Let's Encrypt certificate, `status --probe` | Pass, `ready` |
| B2. Valkey | Pass |
| B3. Cron every minute | Pass, one row a minute |
| B4. Backup to Scaleway (fr-par) | Pass, anonymous read 403 |
| B4. Restore from `MIGRATION.md`, over real SSH | Pass, 42 → 32 → 42 rows |
| B4. Restore Backup screen | Pass, 32 → 42 rows. The Restore button was outside the window, hidden by the long file name: now in `MIGRATION.md` |
| B5. Drift | Pass: reported, exit 1, then none after `deploy` |
| B6. Hostname attached before its DNS | Pass, after a reload of Traefik. Once DNS had moved, it did not ask for the certificate again in 8 minutes, nor after a new `deploy`; 16 s after the reload, `ready` |

Coolify 4.7.13, 23 December 2026:

| Check | Result |
| --- | --- |
| A1. `pnpm test:coolify` | Pass, 3/3. The server had the same resources before and after |
| A2. App deployed with 0.4, redeployed with 0.5 and the same manifest | Pass: 42 rows and the Valkey counter kept, `epsylon.yaml` unchanged, no drift. `plan` writes the same files as 0.4.0 |

Not covered:

- Dokploy installed on the Coolify server (the other way of B0);
- `copy-blobs.mts`, for lack of a real Vercel Blob store, as in 0.4;
- dumps larger than a few kilobytes.

## Clean up

In Dokploy, delete the application, its database and the project: deleting the
application does not delete the database. Delete the dumps from the bucket, then
the server.
