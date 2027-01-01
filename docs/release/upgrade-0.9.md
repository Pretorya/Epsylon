# Upgrade to Epsylon 0.9

English · [Français](upgrade-0.9.fr.md)

Back up your schema v1 `epsylon.yaml` privately. Work in the application
directory, including for a workspace member such as `apps/web`. Keep the
existing target and IDs. A forced initialization discards them.

## Compatibility matrix

All 14 cases passed with **simulated Coolify and Dokploy APIs, DNS and HTTPS**.
The [ten historical cases](upgrade-0.8.md) are retained. The four new cases
use [saved manifests](../../test/fixtures/upgrades/) initialized with
`v0.8.0` against the [pnpm workspace](../../test/e2e/pnpm-turbo/) and edited
with synthetic IDs and operator settings. Each remote fixture runs in both
remote self-hosted and Cloud modes.

| Saved project | Simulated targets | Cases | Expected update |
| --- | --- | --- | --- |
| 0.5, default PostgreSQL 16 | Coolify, local Dokploy | 2 | Adds pnpm 9.15.0. Standalone configuration still needs review. |
| 0.6, Prisma, PostgreSQL 17 | Coolify, local Dokploy | 2 | No change to the migration worker or private build input. |
| 0.6 workspace, PostgreSQL 18 | Coolify, local Dokploy | 2 | Adds `packages/database` to `stack.prismaGenerators`. Keeps `migrations: null`. |
| 0.7 workspace, PostgreSQL 18 | Coolify, local and remote Dokploy, Dokploy Cloud | 4 | Keeps the filtered migration command, IDs and placement. |
| 0.8 workspace, PostgreSQL 18 | Coolify | 1 | Preserves the migration worker and S3 storage with 30-day retention. |
| 0.8 workspace, PostgreSQL 18 | Local Dokploy | 1 | Keeps `serverId`, `migrations` and `migrationId` explicitly null. |
| 0.8 workspace, PostgreSQL 18 | Remote Dokploy, Dokploy Cloud | 2 | Keeps the selected server, migration worker and destination with seven dumps. |

All 0.8 cases preserve a public argument, private build secret, optional
runtime input, pinned Node.js version and saved cron. The simulated host
reports the cron and backup paused. The tests verify those jobs remain
paused with the same IDs and settings. The pause lives on the host.

## Upgrade steps

```sh
epsylon doctor --json
epsylon fix --json
epsylon fix --migrations --json
epsylon fix --build-inputs --json
epsylon fix --lockfile --json
epsylon init --update --dry-run --json
# Review changes and kept entries before writing.
epsylon init --update --json
epsylon init --update --dry-run --json
epsylon plan --json
epsylon deploy --dry-run --json
epsylon status --json
```

1. Review the [local readiness report](../deploy.md#deployment-readiness)
   and the fix previews. Only an explicit `--apply` with a matching
   preview ID authorizes a source edit. Check the migration job and SQL
   history before separating any install or build hook.
2. Compare the database major, generator paths, migration command, input
   flags, job settings and target IDs with your backup. A second update
   should have an empty `changes` list. Updates preserve variable order
   when no names change. Without readable `vercel.json` the saved cron
   remains in place. Review it manually.
3. Regenerate and review the Docker files even if the manifest did not
   change. Check the [local image](../deploy.md#local-image) with test
   inputs only. For the authenticated preview and status, supply your host
   credentials privately. Stop on any unexpected creation, deletion,
   placement mismatch or job edit. Keep a paused job paused until you have
   verified its actual execution history and storage objects.
4. After rollout, use `epsylon status --probe --probe-path /api/health --expect-status 204`
   only if the endpoint should return 204. A previous version can still
   serve the route. Verify the deployed revision and database separately.

## Options to review separately

- Review each secret with `epsylon fix --build-input NAME`. Only `--apply`
  with the reviewed ID enables that access in the manifest. Supply the
  value privately for every build that requires it.
- [npm lock repair](../deploy.md#reviewed-npm-lockfile-repair) requires
  `--resolve --allow-network` followed by `--apply ID --allow-network`.
  Preload a trusted Docker image. Workspaces and competing locks require
  manual review.
- For SWC and Prisma, review the [approved proxy](../deploy.md#approved-artifact-proxy)
  before running `build --artifact-proxy`. The option leaves remote build
  networking unchanged.

## Verification and limits

The [test harness](../../test/manifest-upgrade.ts) compares application files,
repeats updates and plans, and checks existing v1 JSON fields and exit codes.
Preview and status issue only reads. Separate simulated deployments exercise
reuse of the saved IDs before and after the update. A future schema is
rejected with exit 1 without writing the project or contacting a provider.

```sh
pnpm exec vitest run --dir test deploy-database deploy-dokploy -t 'before and after init'
```

The matrix does not run live deployments, execute SQL, inspect real backup
timers or verify restore viability. Upgrading the CLI moves no data or hosts.
