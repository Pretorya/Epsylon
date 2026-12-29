# Upgrade to Epsylon 0.8

English · [Français](upgrade-0.8.fr.md)

Keep your schema v1 `epsylon.yaml` and back it up privately. Run the new
CLI in the app directory, including for a workspace member such as `apps/web`.
Use `init --update`. A forced initialization discards saved resource IDs.

## Compatibility matrix

All ten cases passed against isolated provider APIs and simulated DNS and
HTTPS. The same remote manifest was exercised with both Dokploy modes.
These checks cover CLI behavior. Live deployments are tracked in the
[0.8 runbook](../dogfood/0.8-runbook.md).

| Saved manifest | Providers tested | Expected change from `init --update` |
| --- | --- | --- |
| 0.5, Postgres 16 default | Coolify, local Dokploy | Adds pnpm 9.15.0. Missing standalone output remains a warning. |
| 0.6, Postgres 17, Prisma | Coolify, local Dokploy | None. The migration worker and private build input remain configured. |
| 0.6, pnpm workspace, Postgres 18 | Coolify, local Dokploy | Adds `packages/database` to `stack.prismaGenerators`. Explicit `migrations: null` stays disabled. |
| 0.7, pnpm workspace, Postgres 18 | Coolify, local Dokploy, remote self-hosted Dokploy, Dokploy Cloud | None. The filtered pnpm migration command, generator, build secret flag and original placement are preserved. |

## Steps

```sh
epsylon doctor --json
epsylon init --update --dry-run --json
# Review changes and kept entries before writing.
epsylon init --update --json
epsylon plan --json
epsylon deploy --dry-run --json
epsylon status --json
```

1. Resolve errors and review warnings. For a workspace, confirm the root
   lockfile and any new Prisma generation steps. Keep your database major,
   migration command, variable flags and hosting region. Repeating the
   update should report `updated: false` and an empty `changes` list.
2. Review generated files and any migration warnings before publishing
   them to the host's Git branch. A migration embedded in a package script
   may stop planning. Move it to a reviewed job and verify its history.
3. Preview and status require host credentials. Supply any required build
   inputs privately. Verify the app, database and migration worker IDs.
   Keep `target.dokploy.serverId` absent for an existing local app and
   unchanged for an existing remote or Cloud app. Stop on a placement
   mismatch or an unexpected creation. Changing an ID does not move data.
4. Configuration edits and custom probes are optional. Review
   `epsylon init --fix-next`, then use `--fix-next --apply <preview-id>`
   only if you accept the diff. Ordinary updates leave Next.js config
   alone. After rollout, use e.g. `epsylon status --probe --probe-path
   /api/health --expect-status 204` only for a route with that contract.
   Opt into deployment health checks with `deploy --wait --probe`.

## Automated checks

The [saved fixtures](../../test/fixtures/upgrades/) use synthetic IDs and
reserved hosts. The 0.7 examples start from `v0.7.0` initialization of
[the workspace](../../test/e2e/pnpm-turbo/) with operator overrides.
The [test](../../test/manifest-upgrade.ts) checks schema v1 JSON, exit 0,
read-only previews and status, repeated plans and reuse before and after
refresh. A schema v2 input returns `MANIFEST_INVALID` and exit 1 during
update and deployment preview without writes or host calls.

```sh
pnpm exec vitest run --dir test deploy-database deploy-dokploy -t 'before and after init'
```
