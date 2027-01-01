# Reviewed build inputs and conditional migrations in 0.9

Issues #285 and #287 revisit five [pinned apps](../../scripts/benchmark/apps.json)
from [the original measurement](public-apps-0.9.md). The original matrix
and scores remain unchanged. The assisted runs below used only exact
`fix` previews approved individually in clean checkouts. The harness
checked each applied ID and the changed file against the snapshot.
BuildKit received synthetic private inputs through secret mounts and the
same public argument defaults as the original benchmark. No live services
or production credentials were supplied.

## Assisted results

| Pin | Approved changes | Plan | Image and offline HTTP | Remaining work |
| --- | --- | --- | --- | --- |
| nextjs/saas-starter `6e33e58b1e55` | Standalone, `POSTGRES_URL`, `STRIPE_SECRET_KEY` | Passed | Build failed | The missing URL no longer stops collection and the Stripe client initializes. Prerendering `/pricing` tries to reach Stripe from the isolated builder. Review request-time pricing or a controlled data source. No runtime test. |
| spliit-app/spliit `f293974bb3f0` | Split postinstall, retain Prisma generation, approve `POSTGRES_PRISMA_URL` and `POSTGRES_URL_NON_POOLING` | Passed | Built, 200 | Both required URL checks in the refined schema passed. No database claim from this HTTP response. Verify managed aliases and migrations before rollout. |
| lukevella/rallly `969fc6ecdbf2` | `DATABASE_URL`, `SECRET_PASSWORD` and `SUPPORT_EMAIL` under `apps/web` | Passed | Build failed | No missing private inputs in the reported errors. `NEXT_PUBLIC_COOKIE_DOMAIN` rejects the synthetic URL during page collection. Supply a bare domain separately. Workspace tracing, self-hosting and runtime remain unverified in this run. |
| vercel/chatbot `a8989b522fa3` | Standalone, save the wrapper job, then remove the build invocation | Passed | Built, 307 to `/api/auth/guest` | Test the database separately. The redirect alone proves no read. |
| umami-software/umami `71b7be542490` | None | Blocked | No build | Preserve validation and resolve both skip flags before separating the job. |

The independent `check` command flagged `third-party-data-eu` on the
four planned apps and `secrets-not-in-repo` on Chatbot. Review these
findings before any deployment. Umami's check left eight rules unverifiable.
The replay does not establish compliance.

## Follow-up controls for the two failed builds

These experiments used the same pins and disposable copies. They do not
change the assisted scores. Each started with the CLI changes listed above.

- **SaaS starter.** In `app/(dashboard)/pricing/page.tsx`, replacing
  `export const revalidate = 3600;` with `export const dynamic = 'force-dynamic';`
  let the build finish. Next.js marked `/pricing` dynamic and `/` returned
  200 offline. Live Stripe pricing was not tested.
- **Rallly.** Setting only `NEXT_PUBLIC_COOKIE_DOMAIN=example.invalid` exposed
  a second invalid synthetic input. With `NEXT_PUBLIC_SELF_HOSTED=true` as
  well, the image built without a source or tracing edit. Without a database
  the root returned 500 with Prisma `P1001`.

Separate configured runs used the existing `--postgres nextjs/saas-starter`
and `--postgres lukevella/rallly` profiles. The starter applied one migration
and returned 200 from its benchmark route with a verified `users` read.
Rallly used workspace-root tracing and its dedicated migration job. It
applied all 186 migrations, passed the login redirect check and served
`/login` with 200 and a verified `instance_licenses` read. Both runs cleaned
up their isolated PostgreSQL resources. A separate `epsylon check` replay
still failed `third-party-data-eu` on both projects.

## Conditional paths

Chatbot runs `tsx lib/db/migrate && next build` from the repository root.
The original file loads dotenv, logs progress and timing, skips with exit
0 for a missing or empty `POSTGRES_URL` and otherwise awaits the Drizzle
migrator against `lib/db/migrations`. Errors exit 1. The first approval
sets the local `tsx` executable and the original file as an argument list.
The second changes only `scripts.build` to `next build`. No migration
invocation remains in install or build. The generated Compose job requires
a nonempty managed URL and passes it under `POSTGRES_URL`. The wrapper's
successful skip cannot satisfy that prerequisite.

The separate `--conditional` control adds a benchmark-only route calling
the application's `getUser` with a synthetic address. This probe is excluded
from the assisted score. Both images built. On an isolated PostgreSQL 18
network the wrapper skipped without a URL, then exited 1 without permission
to create the schema. Neither attempt qualified for database credit.
After restoring permissions the job applied exactly one migration. The
recorded hash matched `0000_initial.sql` and its timestamp matched the
journal (`1710000000000`). After resetting `pg_stat_statements` the root
redirected as expected and the probe returned 200 with a verified read of
`User`. The runner removed the containers and network. The independent
Compose failure test kept the previous web container serving after a failed
migration.

Umami invokes `node scripts/check-db.js` from the root via `check:db`,
after environment validation and client generation. A truthy `SKIP_DB_CHECK`
exits 0 immediately. Otherwise the script loads `DATABASE_URL`, checks the
environment, connects and requires PostgreSQL 9.4 or newer. A truthy
`SKIP_DB_MIGRATION` bypasses only the last step. That step runs
`prisma migrate deploy` with `DIRECT_DATABASE_URL` falling back to
`DATABASE_URL` and 27 migrations in `prisma/migrations`. A failure exits 1.
Removing the script would lose checks and change ordering with the remaining
build tasks. The CLI returns `manual` without an ID. The earlier configured
Umami result is excluded.

## Reproduce

Use the [benchmark isolation requirements](public-apps-0.9.md) on a
disposable Docker host. Keep output directories private. The first command
after the build accepts an optional single `owner/repo` after `--fixes`.

```sh
pnpm build
out=$(mktemp -d)
bash scripts/benchmark/run.sh --allow-public-builds "$out/assisted" --fixes
bash scripts/benchmark/run.sh --allow-public-builds "$out/connected" --conditional
```

Read the per-pin JSON and `connected/postgres.json`. Keep build logs local.
Run `pnpm test:compose` separately so the Docker inventory stays stable.
