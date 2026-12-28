# Epsylon 0.7 on the ten public apps from #182

**7 of 10 images built with documented changes**, above the six-image goal
for [#220](https://github.com/Pretorya/Epsylon/issues/220).
Four returned HTTP 200 or 307 on `/`. Three returned 500. No sample was
deployed. No database or external account was available at startup.

We tested `014ee74` on 2026-12-27 after #206–#211, before the version bump.
The [machine-readable results](public-apps-0.7.json) include full commit
IDs, adjustments, per-step outcomes and generated migration commands.
The same pins were used in [0.5](public-apps-0.5.md) and
[0.6](public-apps-0.6.md).

## Comparison

Every `init` exited 0. Each result below gives `plan / check / build / HTTP`.
Numbers before HTTP are exit codes. A dash means the step did not run.
The two passes start from independent copies of each archive.

| Repository | 0.6 image | Original | Configured |
| --- | --- | --- | --- |
| [nextjs/saas-starter](https://github.com/nextjs/saas-starter/tree/6e33e58b1e55) | No | 0 / 1 / 1 / – | 0 / 1 / 0 / 200 |
| [vercel/chatbot](https://github.com/vercel/chatbot/tree/a8989b522fa3) | Yes | 1 / 1 / – / – | 0 / 1 / 0 / 307 |
| [ixartz/Next-js-Boilerplate](https://github.com/ixartz/Next-js-Boilerplate/tree/bdb82ed7a852) | No | 1 / 1 / – / – | 0 / 1 / 1 / – |
| [spliit-app/spliit](https://github.com/spliit-app/spliit/tree/f293974bb3f0) | No | 1 / 1 / – / – | 0 / 1 / 0 / 200 |
| [prisma/nextjs-prisma-postgres-demo](https://github.com/prisma/nextjs-prisma-postgres-demo/tree/46c82a2d4205) | No | 0 / 0 / 1 / – | 0 / 0 / 0 / 500 |
| [umami-software/umami](https://github.com/umami-software/umami/tree/71b7be542490) | No | 1 / 0 / – / – | 0 / 0 / 0 / 500 |
| [boxyhq/saas-starter-kit](https://github.com/boxyhq/saas-starter-kit/tree/abc9b686823c) | No | 1 / 1 / – / – | 1 / 1 / – / – |
| [mickasmt/next-saas-stripe-starter](https://github.com/mickasmt/next-saas-stripe-starter/tree/c6df229ae73c) | Yes | 0 / 1 / 1 / – | 0 / 1 / 0 / 200 |
| [lukevella/rallly](https://github.com/lukevella/rallly/tree/969fc6ecdbf2) | No | 0 / 1 / 1 / – | 0 / 1 / 0 / 500 |
| [shadcn-ui/taxonomy](https://github.com/shadcn-ui/taxonomy/tree/298a8857c712) | No | 0 / 1 / 1 / – | 0 / 1 / 1 / – |

**Why zero original images after two in 0.6?** The earlier run already
allowed standalone output and workspace overrides. The original pass now
leaves application files and the result of `init` untouched. The Stripe
starter lacks `.next/standalone`. Chatbot used to print a migration skip
and still build. Its plan now stops, as do the newly identified migration
hooks in ixartz and Umami. Both 0.6 images build in the configured pass.
The gain of five includes edits to application code and scripts.

All eight `check` exits of 1 in each pass come from `third-party-data-eu`.
Review actual SDK use, recipients and regions for those apps. A detected
package alone cannot establish the transfer destination. Some rules also
lack evidence when planning stops. A passing check cannot predict startup.

## What changed and what to try next

The [exact edits](../../scripts/benchmark/configure.mjs) run after `init`
and before `plan`. They leave the lockfiles and generated Dockerfiles alone.
The JSON lists each synthetic build input by name.

- **SaaS starter** needs `POSTGRES_URL` while collecting page data. Enable
  standalone, mount synthetic `POSTGRES_URL` and `STRIPE_SECRET_KEY` and
  fetch Stripe pricing at request time. Exercise pricing and checkout
  separately in a test environment after the Drizzle job.
- **Chatbot** conditionally skips its build migration without `POSTGRES_URL`.
  Enable standalone and replace `tsx lib/db/migrate && next build` with
  `next build` plus `database.migrations: drizzle`. The pinned Drizzle
  config uses the same `lib/db/migrations` and the job maps `DATABASE_URL`
  to `POSTGRES_URL`. Verify the journal on a disposable database before
  testing the authenticated route behind the redirect.
- **Next.js Boilerplate** directly runs `db:migrate`. Enable standalone,
  leave `next build` in the build script and use the detected Drizzle job.
  `npm ci` still rejects Next 16.4.6 in the lock against 16.5.0 in the
  manifest. Pick one package manager, regenerate and review its lockfile
  with install scripts disabled, then retry a frozen install.
- **Spliit** runs `prisma migrate deploy` during `postinstall`. Keep it in
  the separate Prisma job, generate the custom client before `next build`
  and allow `DATABASE_URL` as a fallback in `prisma.config.ts`. Supply
  synthetic `POSTGRES_PRISMA_URL` and `POSTGRES_URL_NON_POOLING` for build.
  Test a write after applying the schema to a disposable database.
- **Prisma demo** tries to fetch SWC outside the dependency proxy. Enable
  `NODE_USE_ENV_PROXY=1` for the build, standalone output and request-time
  rendering for `/` and `/posts`. The build still logs database warnings.
  Startup reports `PrismaClientInitializationError`. The client uses
  Accelerate and there is no checked-in migration history. Review schema
  provisioning and test a direct client or isolated Accelerate endpoint.
- **Umami** runs `prisma migrate deploy` from its conditional `check:db`.
  Move migration to the Prisma job, keep `check:env` and `build:db`, supply
  a synthetic `DATABASE_URL` and set `SKIP_BUILD_GEO=1` for GeoLite only.
  No database skip flags are set. The 500 yielded no recognized error code.
  Restore the connection and version preflight from `check:db` against a
  test database, apply migrations and inspect server logs on a retry.
- **BoxyHQ** still calls `prisma db push`. Both plans block it. Review a
  migration history and baseline existing databases before replacing the
  push with a dedicated migration job. Neither pass builds this image.
- **Next SaaS Stripe starter** only needs standalone output. Check the
  Drizzle job and billing separately. The home page never tests payments.
- **Rallly** now generates the shared client from `apps/web`. The original
  cookie domain fails validation. Trace from the workspace root, set
  `NEXT_PUBLIC_SELF_HOSTED=true` and `NEXT_PUBLIC_COOKIE_DOMAIN=example.invalid`,
  and mount synthetic `DATABASE_URL`, `SECRET_PASSWORD` and `SUPPORT_EMAIL`.
  Preserve the `vercel.json` deploy step as `pnpm --filter @rallly/database
  exec prisma migrate deploy`. The offline request returns Prisma `P1001`.
  Check database connectivity and rerun the job before testing scheduling.
- **Taxonomy** rejects missing environment values. Enable standalone and
  provide synthetic inputs for all detected private names, including a
  loopback MySQL URL. Prisma 4.13 then fails to load `libssl.so.1.1` on
  Alpine. Upgrade the client and engine together for the base image and
  retest the older Contentlayer toolchain. Managed Postgres stays off.

## Migration and scoring checks

Five original plans must report the expected direct or conditional risk
before a build can be attempted. The runner stops on an unexpected missing
guard. No force flag is used. It checks the generated Compose migration
target and reads the Dockerfile job command. The scorer requires the
reviewed command for each applicable app and rejects missing jobs, unresolved
risks, logged migration skips and missing or failed builds. A successful
build counts independently of a `check` warning or an HTTP error.

These checks verify the planned handoff. No migration was executed and the
log scan alone cannot prove database state. Test real jobs and row counts
separately using the [release runbook](../dogfood/0.7-runbook.md).

## Reproduce

Use a disposable Linux Docker host with no production routes, secrets,
private registries, SSH agent or cloud credentials. Public install and
build scripts execute arbitrary code. Use Bash, GNU tar and coreutils,
curl, Node 24, pnpm and Docker with Buildx. Allow room for a 14 GiB
builder and its cache. This run used Linux amd64, Node 24.12.0, Docker
29.4.2 and Buildx 0.33.0. Public archives come from GitHub codeload.
The [pins](../../scripts/benchmark/apps.json) fix the source revisions.
Base tags and remote dependencies can change. Replays reused BuildKit
cache and the downloaded archives.

```sh
pnpm install --frozen-lockfile
pnpm build
bash scripts/benchmark/run.sh --allow-public-builds /tmp/epsylon-public-07
```

Choose a **new** output directory. The trusted CLI inspects extracted
sources. Only Docker runs public app code. A temporary Docker configuration
and internal builder network limit access. A [CONNECT proxy](../../scripts/benchmark/proxy.mjs)
allows specific dependency hosts over port 443, including GitHub release
assets for Sharp. Buildx uses the repository root as context, the generated
Dockerfile and mirrored Node Alpine images via `mirror.gcr.io`. Both passes
give public variables `https://example.invalid` unless overridden above.
Private build inputs use BuildKit secret mounts with disposable values.
These are benchmark inputs only. Each probe receives the same inputs,
runs with `--network=none` and requests `http://127.0.0.1:3000/` inside
the container without following redirects.

Keep raw logs and CLI envelopes private. Compare `results.json` with the
checked-in JSON. A `null` step was never run and `"failed"` means the HTTP
probe received no status. The exit trap removes temporary sources, sample
images, containers, builder cache and network. After saving the summary,
delete the chosen output directory and discard the host including cached
base images. If interrupted before cleanup, discard the disposable host.

CI only runs the offline reporting test. To run it locally use
`pnpm exec vitest run --dir test benchmark`.
