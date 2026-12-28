# Public apps with disposable PostgreSQL

Four of the ten [pinned revisions](../../scripts/benchmark/apps.json) passed
a database-backed check on top of Epsylon `e2a4005` for [#239](https://github.com/Pretorya/Epsylon/issues/239)
and [#240](https://github.com/Pretorya/Epsylon/issues/240). Six were skipped.
The [recorded run](postgres-0.8.json) is separate from the
[0.7 image benchmark](public-apps-0.7.md). It measures startup and one read
on a fresh schema. It does not cover upgrades, sign-in or a full user journey.

## Results

The offline column uses the same configured image as the PostgreSQL column.
Both request `/` without following redirects. The final column requires
the expected response and a matching query from the application role in
`pg_stat_statements` after the migration statistics have been reset.

| App | Offline | PostgreSQL | Applied | Additional evidence |
| --- | --- | --- | ---: | --- |
| nextjs/saas-starter | 200 | 200 | 1 | `/api/epsylon-benchmark` returned 200 with an empty result from `users` |
| spliit-app/spliit | 200 | 200 | 28 | `/api/health/readiness` returned 200, reported a healthy database and issued `SELECT 1` |
| umami-software/umami | 500 | 200 | 27 | `/api/share/epsylon-missing` read `share` and returned the expected 404 with `error.code` equal to `not-found` |
| lukevella/rallly | 500 | 200 | 186 | The root redirected to `/login` in the HTML stream, the login page returned 200 HTML and the app read `instance_licenses` |

### Umami

The first failure occurred on the offline root request. The only diagnostic
needed was `APP_SECRET must be set`. The pinned [instrumentation](https://github.com/umami-software/umami/blob/71b7be542490/src/instrumentation.ts)
calls [getAppSecret](https://github.com/umami-software/umami/blob/71b7be542490/src/lib/app-secret.ts).
The generated manifest already marks this variable required and secret,
and Compose forwards it. The offline harness supplied build inputs only.
Adding a random runtime-only `APP_SECRET` to **the very same image**, still
with networking disabled, changed 500 to 200 (`runtimeControl`). The
[share handler](https://github.com/umami-software/umami/blob/71b7be542490/src/app/api/share/%5Bslug%5D/route.ts)
and the database query establish that the connected run can also read data.

The original conditional `check:db` hook still blocks planning. The
configured copy removes the hook from the build and runs the generated
Prisma job before startup. Neither `SKIP_DB_CHECK` nor `SKIP_DB_MIGRATION`
is set. Only the optional GeoLite download is disabled.

### Rallly

The image built successfully. The offline root returned 500 with
`PrismaClientKnownRequestError` and `P1001` when Prisma could not reach
the synthetic loopback database. With the migrated database reachable
through `DATABASE_URL`, the [layout](https://github.com/lukevella/rallly/blob/969fc6ecdbf2/apps/web/src/app/layout.tsx)
can load the self-hosted instance policy, including the
[license lookup](https://github.com/lukevella/rallly/blob/969fc6ecdbf2/apps/web/src/features/licensing/data.ts).
A 200 on its own would miss a broken redirect. The probe requires the
Next.js `NEXT_REDIRECT;replace;/login;307;` marker in a 200 response or
an HTTP 307 to `/login`, then fetches the destination separately.

Both variants use the configured workspace tracing root, self-hosted
mode, a bare cookie domain and disposable inputs. The job starts in
`apps/web` and runs `pnpm --filter @rallly/database exec prisma migrate deploy`.
The original SQL, generated paths and Epsylon runtime wiring worked.
No CLI change was needed for either app. These checks require no live
email, license, payment or analytics account. They do not test those integrations.

## What can run

The [profiles](../../scripts/benchmark/postgres.mjs) bind each permitted
revision to its working directory, migration job, SQL files and expected
count. Review the sorted relative SQL paths and contents before changing
a digest. Each path and each file is followed by a zero byte in the SHA-256
input. The generated job must match the [command list](../../scripts/benchmark/report.mjs).
No seed command is allowed. No application receives database credentials
during build. The [configured edits](../../scripts/benchmark/configure.mjs)
use synthetic build values.

- Umami and Spliit use `prisma migrate deploy`. Spliit uses the same
  disposable database for its pooled and non-pooling URL variables.
- Rallly uses the workspace Prisma command above.
- The Next.js starter runs `drizzle-kit migrate`. For this profile only,
  [the runner](../../scripts/benchmark/run.mjs) adds a read-only route
  to the temporary copy using the app's Drizzle client. The public home
  page alone does not demonstrate a query. The route expects no users.
- BoxyHQ requires an unsafe `db push`. Taxonomy uses MySQL.
- The [Prisma demo](prisma-accelerate-0.8.md) lacks migration history
  and depends on Prisma Accelerate. The separate Node.js experiment
  changes the client and queries. The pinned app remains skipped.
- Chatbot, Next-js-Boilerplate and next-saas-stripe-starter have no
  reviewed SQL and probe pair in this profile. They remain unverified.

## Reproduce

Use a disposable Linux Docker host with no production access, credentials,
SSH agent or private registries. Public dependency scripts run arbitrary
code. Use Bash, GNU coreutils and tar, curl, Node 24, pnpm and Docker with
Buildx and isolated bridge support. Allow space for a 14 GiB builder and
its cache. This run used Docker 29.4.2 and reused the isolated BuildKit
cache and pinned archives. Image tags and registry contents can change.

```sh
pnpm install --frozen-lockfile
pnpm build
bash scripts/benchmark/run.sh --allow-public-builds /tmp/epsylon-pg --postgres
```

Choose a **new output directory** on each run. Append
`umami-software/umami` or `lukevella/rallly` after `--postgres` to replay
one comparison. Omit the profile and repository to reproduce the two
independent offline passes. Run `pnpm exec vitest run --dir test benchmark`
to check the reports and failure paths without Docker.

Builds use the existing dependency proxy. Each connected sample gets
a fresh internal network without a host gateway, a PostgreSQL 18 tmpfs
and random passwords for separate administrator and application roles.
The job and app have no host mounts, published ports or proxy access.
Database readiness has a 40 second limit, migration 180 seconds and HTTP
60 seconds. Cleanup removes containers with their volumes and the private
network. The shell trap retries removal on exit and removes the builder,
proxy, sample images and temporary sources. Discard the host if interrupted
before cleanup. Keep raw logs and CLI output private.

Only share `postgres.json`. A `blocked` row represents a skipped pin.
A `failed` field identifies the first failed step. A null result means
no observation. `steps` holds exit codes including separate `check`
findings, which do not determine startup. Only `postgres.verified: true`
counts, requiring readiness, a successful job, the exact recorded migration
count, both HTTP checks, database evidence and cleanup. An unsuccessful
reviewed sample makes the run exit nonzero. A skipped sample contributes
nothing even if the command exits zero.
