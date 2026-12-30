# Six public apps with disposable PostgreSQL in 0.9

The [sanitized report](postgres-0.9.json) covers the ten
[pinned applications](../../scripts/benchmark/apps.json) for
[#270](https://github.com/Pretorya/Epsylon/issues/270). Six passed, including
the [four from 0.8](postgres-0.8.md). Four were skipped. The measurement
covers a fresh schema and one application read. It does not cover upgrades,
authentication, billing or other live integrations.

| Application | Offline `/` | Connected `/` | Migrations | Connected probe and SQL evidence |
| --- | ---: | ---: | ---: | --- |
| Next.js SaaS starter | 200 | 200 | 1 | `/api/epsylon-benchmark` returned 200 and queried `users` |
| Chatbot | 307 | 307 | 1 | `/api/auth/epsylon-benchmark` returned 200 and queried `User` |
| Next-js-Boilerplate | 200 | 200 | 1 | `/counter` returned 200 and read the synthetic value 3 from `counter` |
| Spliit | 200 | 200 | 28 | `/api/health/readiness` returned 200 with a healthy database and `SELECT 1` |
| Umami | 500 | 200 | 27 | `/api/share/epsylon-missing` returned the expected 404 after reading `share` |
| Rallly | 500 | 200 | 186 | Root streamed the login redirect, `/login` returned 200 and the app queried `instance_licenses` |

Each pair used a single configured web image, first with networking
disabled and then on a new internal bridge with an isolated gateway.
Umami also returned 200 offline after receiving a synthetic runtime-only
`APP_SECRET`. The report retains separate `check` findings. That command exited 1
on all six tested pins except Umami. Review the technical findings
independently of the successful migration and read checks.

## Profile review

Both new pins have a single Drizzle migration and a matching journal entry.
The [profiles](../../scripts/benchmark/postgres.mjs) bind the full revision,
working directory, SQL digest, expected responses and table before running.
The [job gate](../../scripts/benchmark/report.mjs) checks the generated argv
`["./node_modules/.bin/drizzle-kit", "migrate"]` in the repository root.
Both jobs require exactly one row in `drizzle.__drizzle_migrations`.
For each sorted relative SQL path, hash the path, a zero byte, the file
contents and a zero byte using SHA-256. No SQL history is generated.

| Pin and SQL file | Digest |
| --- | --- |
| [Chatbot 0000_initial.sql](https://github.com/vercel/chatbot/blob/a8989b522fa3672a2ae52f053105e40993b36ca1/lib/db/migrations/0000_initial.sql) | `c031e945f3b192f1ae23f79d0208522f56521acf0287d66e168cfb2bf9e5dbe5` |
| [ixartz 0000_init-db.sql](https://github.com/ixartz/Next-js-Boilerplate/blob/bdb82ed7a8527830f67c11cd9964d57386f30d97/migrations/0000_init-db.sql) | `b92bd7d2167a49a678f274f83412d621a1d2fddd67ddafdc73ffdb2443e23c33` |

- Chatbot uses `POSTGRES_URL`. The temporary standalone copy moves the
  conditional build hook to the reviewed job. The root must return 307
  to the guest path `/api/auth/guest` in both runs. Nothing follows this
  redirect. A benchmark-only handler under `/api/auth` calls the pinned
  [getUser](https://github.com/vercel/chatbot/blob/a8989b522fa3672a2ae52f053105e40993b36ca1/lib/db/queries.ts)
  after `connection()`. It returns a boolean for an empty result from a
  synthetic email lookup. No guest session or AI service is needed.
- ixartz uses `DATABASE_URL`. The temporary copy moves the direct build
  migration into the job, refreshes the reviewed npm lock, supplies
  synthetic Clerk settings and leaves Better Stack forwarding unset.
  The probe sends `PUT /api/counter` with `{"increment":3}`, requires
  a 200 response with the new count, and then requires `Count: 3` in
  the English HTML rendered by [CurrentCount](https://github.com/ixartz/Next-js-Boilerplate/blob/bdb82ed7a8527830f67c11cd9964d57386f30d97/src/components/CurrentCount.tsx).

PostgreSQL 18 runs on tmpfs with disposable admin and application passwords.
No database credential reaches the build. After a successful job, the
harness checks the exact applied count, resets `pg_stat_statements`, then
starts the web container. A matching SELECT by the application role and
the expected HTTP predicates must both pass. A redirect, a migration query
or a write alone earns no credit. Cleanup failure invalidates the run.

## Skipped revisions

- [Stripe starter](https://github.com/mickasmt/next-saas-stripe-starter/blob/c6df229ae73c207e87356d5e592779c511a9b56d/lib/db/index.ts)
  has SQL history. Its Neon WebSocket pool requires a transport the
  private PostgreSQL bridge does not provide.
- [Prisma demo](prisma-accelerate-0.8.md) has no migration history and
  requires Accelerate. Its [SWC experiment](artifacts-0.9.md) is separate.
- BoxyHQ requires an unsafe schema push. Taxonomy targets MySQL.

## Reproduce

Use a disposable Linux Docker host with no production access, private
registries, credentials or SSH agent. Public dependency scripts run in
Docker. The recorded run used Node 24, pnpm 10.33.0, Docker 29.4.2,
Buildx 0.33.0, a 14 GiB builder and the existing
[allowlisted HTTPS proxy](../../scripts/benchmark/proxy.mjs). Only the
build uses this proxy. The migration and application containers have no
external access, host ports or host mounts. Image tags can change.

Start with the [0.8 reviewed lock procedure](public-apps-0.8.md#reproduce)
through the diff review. Use its private `tmp` directory and the same
verified SHA-256 digest `90f5e2857d65f70af5beff5ce4df90f3e32050d14ff46282f5954f682fb1d90e`.
Run the following in the same shell from the Epsylon checkout.

```bash
pnpm build
export EPSYLON_IXARTZ_LOCK="$tmp/reviewed-lock.json"
bash scripts/benchmark/run.sh --allow-public-builds "$tmp/pg09" --postgres
pnpm exec vitest run --dir test benchmark
```

Use a new output directory each time. Append `vercel/chatbot` or
`ixartz/Next-js-Boilerplate` after `--postgres` for one sample. The lock
is needed only for runs that include ixartz. Publish only `postgres.json`
after a successful run. Remove private logs and sources after review.
The exit trap retries cleanup and checks for remaining containers,
volumes and networks under the unique builder name. A negative test with the original ixartz lock
failed its digest check before any sample build and left no test resources.
