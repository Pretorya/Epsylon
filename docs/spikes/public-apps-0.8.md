# Epsylon 0.8 on ten public Next.js applications

The candidate built **8 of 10 configured images**, up from seven in
[0.7](public-apps-0.7.md). **None built untouched**. The extra image is
ixartz, after a reviewed npm lock refresh and application settings.
The PostgreSQL runs measure a separate question, whether an application
can migrate and read from a reachable database.

[Full results and commit IDs](public-apps-0.8.json) ·
[Source pins](../../scripts/benchmark/apps.json) ·
[PostgreSQL profiles](postgres-0.8.md)

## Scorecard

| Measure | Goal | Observed |
| --- | ---: | ---: |
| Successful initialization in both passes | 10 | 10 |
| Untouched images | 3 | 0 |
| Configured images | 8 | 8 |
| Applications with the expected HTTP outcome | 6 | 7 |
| Verified PostgreSQL migrations and reads | 4 | 4 |

An image counts only with a successful plan and build, the reviewed job
command when required, and no unresolved migration risk or detected skip.
A `check` finding is recorded independently. An opted-in Next.js edit counts
as configuration. No external accounts or real customer data were used.

We defined the root contracts before the runs. Expect HTTP 200 on `/`
except for Chatbot (307 to the guest path `/api/auth/guest`) and Rallly
(a 307 or a streamed redirect to `/login` plus 200 HTML there). The probe
does not follow redirects automatically. The PostgreSQL profiles also
require their specific route and query below. Count each application once,
using its verified connected result where available. Of the seven expected
outcomes, five are ordinary 200s and two are redirects. A guest redirect
does not establish that sign-in works.

## Independent image builds and offline startup

Each cell gives **plan / check / build / HTTP**. The first three entries
are exit codes. A dash means the step was skipped. All 20 initializations
exited 0. Startup here used no network outside the container and no database.
The 0.7 column shows the configured image's offline response on the same pin.

| App and source revision | 0.7 | Untouched | Configured |
| --- | --- | --- | --- |
| [nextjs/saas-starter](https://github.com/nextjs/saas-starter/tree/6e33e58b1e553a41fe22e6b941a7229a002de361) | 200 | 0 / 1 / 1 / – | 0 / 1 / 0 / 200 |
| [vercel/chatbot](https://github.com/vercel/chatbot/tree/a8989b522fa3672a2ae52f053105e40993b36ca1) | 307 | 1 / 1 / – / – | 0 / 1 / 0 / 307 |
| [ixartz/Next-js-Boilerplate](https://github.com/ixartz/Next-js-Boilerplate/tree/bdb82ed7a8527830f67c11cd9964d57386f30d97) | – | 1 / 1 / – / – | 0 / 1 / 0 / 200 |
| [spliit-app/spliit](https://github.com/spliit-app/spliit/tree/f293974bb3f0da063c1ced76a4abeb48eddee1e3) | 200 | 1 / 1 / – / – | 0 / 1 / 0 / 200 |
| [prisma/nextjs-prisma-postgres-demo](https://github.com/prisma/nextjs-prisma-postgres-demo/tree/46c82a2d42053ca6d65608263bd3f9b6a06b9f3b) | 500 | 0 / 0 / 1 / – | 0 / 0 / 0 / 500 |
| [umami-software/umami](https://github.com/umami-software/umami/tree/71b7be542490e6b7b342e4cf6873af592fbc1833) | 500 | 1 / 0 / – / – | 0 / 0 / 0 / 500 |
| [boxyhq/saas-starter-kit](https://github.com/boxyhq/saas-starter-kit/tree/abc9b686823cbfb4973c79bc36fea37a3244be6c) | – | 1 / 1 / – / – | 1 / 1 / – / – |
| [mickasmt/next-saas-stripe-starter](https://github.com/mickasmt/next-saas-stripe-starter/tree/c6df229ae73c207e87356d5e592779c511a9b56d) | 200 | 0 / 1 / 1 / – | 0 / 1 / 0 / 200 |
| [lukevella/rallly](https://github.com/lukevella/rallly/tree/969fc6ecdbf21f27697ca29260a8a8f0ebbfd07f) | 500 | 0 / 1 / 1 / – | 0 / 1 / 0 / 500 |
| [shadcn-ui/taxonomy](https://github.com/shadcn-ui/taxonomy/tree/298a8857c7128a0d121e7f699dfd729f23b3966d) | – | 0 / 1 / 1 / – | 0 / 1 / 1 / – |

The configured offline pass moved from three to four HTTP 200s with one
307 in each release. No previously successful image regressed. Eight
`check` results per pass flagged `third-party-data-eu`. Check SDK use and
regions separately. A zero exit on the Prisma demo or Umami did not
predict application readiness.

### Why the untouched goal was missed

Five original plans stopped before building. Chatbot and Umami have
conditional migration hooks. The ixartz build and Spliit postinstall run
migrations directly. BoxyHQ uses `prisma db push` and remains blocked in
both passes. No force flag, fabricated migration history or database
skip switch was used.

The other five original builds failed. The Next.js starter required
`POSTGRES_URL` during page collection. The Prisma demo's SWC fetch failed
inside the restricted build network. The Stripe starter produced no
standalone directory. Rallly and Taxonomy rejected environment values.
Automatic config edits cannot count toward this target and would not
resolve all of these failures.

### What changed in the configured copies

The [configuration script](../../scripts/benchmark/configure.mjs) records
the manual decisions as `adjustments`. The two entries in `automatic` used
`init --fix-next` and its matching preview ID. The runner requires the exact
reviewed insertion. The rest were explicit edits or benchmark inputs.

- **Next.js SaaS starter** used automatic standalone output, request-time
  Stripe pricing and synthetic database and Stripe inputs. No checkout was run.
- **Chatbot** needed a manual standalone edit in its wrapped config. Replace
  the conditional build migration with the separate Drizzle job.
- **ixartz** moved the direct migration to the detected Drizzle job.
  Enable standalone in the base config. The npm lock selected Next 16.4.6
  while the app requires 16.5.0. Keep the requested version, refresh npm's
  lock and use `npm ci`. The other Bun lock remains an ambiguity. Supply
  synthetic Clerk and database inputs and a valid logging level. The public
  page responded without exercising protected routes.
- **Spliit** moved migrations out of postinstall, generated the custom
  Prisma client before building and accepted a direct database URL fallback.
- **Prisma demo** used automatic standalone output, the build proxy for Node
  fetch and request-time rendering. Its offline 500 remains. The pin requires
  [Accelerate](prisma-accelerate-0.8.md) and lacks migration history.
- **Umami** kept its environment check and client generation, moved the
  migration into the Prisma job and omitted the optional GeoLite download.
- **BoxyHQ** still requires a reviewed schema baseline before replacing
  `db push`. Neither pass attempted a build or a migration.
- **Stripe starter** needed standalone output inside the plugin configuration.
- **Rallly** needed the workspace tracing root, self-hosting mode, a bare
  cookie domain and synthetic inputs. Keep its filtered pnpm Prisma job.
- **Taxonomy** progressed past environment validation with standalone
  output and synthetic inputs. Prisma 4.13.0 could not load `libssl.so.1.1`
  on Alpine. Its schema uses MySQL. Managed PostgreSQL is inappropriate.

## Database-backed runs

These were independent builds from the same pins. Each comparison below
uses the same image for the offline control and the connected probe.
The migration job runs on a private PostgreSQL 18.7 tmpfs database. The
runner counts applied migrations and resets `pg_stat_statements` before
starting the app. A pass requires the expected application response and
a matching SELECT by the application role, followed by successful cleanup.

| App | Offline → connected root | Applied | Application evidence |
| --- | --- | ---: | --- |
| Next.js SaaS starter | 200 → 200 | 1 | A test-only `/api/epsylon-benchmark` route returned 200 and queried the empty `users` table with the app's Drizzle client. |
| Spliit | 200 → 200 | 28 | `/api/health/readiness` returned 200, reported a healthy database and issued `SELECT 1`. |
| Umami | 500 → 200 | 27 | `/api/share/epsylon-missing` read `share` and returned the expected 404 and `not-found` code. |
| Rallly | 500 → 200 | 186 | The HTML stream redirected to `/login`. That page returned 200 HTML and the app read `instance_licenses`. |

Umami already returned 200 without networking after adding only a random
runtime `APP_SECRET`. Its root improvement cannot be attributed to PostgreSQL.
Rallly failed offline with Prisma `P1001` and passed when connected. The
other two home pages passed offline too. Their dedicated probes demonstrate
access to the database.

Only these four pins have a reviewed migration history, SQL digest, command
and matching read probe. Chatbot, ixartz and the Stripe starter have no
approved SQL and probe pair. The Prisma demo, BoxyHQ and Taxonomy have the
blockers above. Their six database runs were skipped. An offline command
in the JSON is a planned job only.

## Reproduce

Tested CLI [96e4d61](https://github.com/Pretorya/Epsylon/commit/96e4d61288ab450425d81d52d27c56826fab48aa)
with the #248 benchmark scripts. Use the repository checkout containing
this report. The CLI sources are unchanged from that commit. The pre-release
package still identifies itself as 0.7.0. The host used Linux amd64, Node
24.12.0, pnpm 10.33.0, Docker 29.4.2 and Buildx 0.33.0. The lock refresh
used Node 24.24.0 and npm 11.21.3. Other image tags and remote dependencies
can change. Run on a disposable Docker host without production routes,
credentials or private registries. Public dependency scripts run in Docker.
Allow at least 14 GiB for the builder and space for its cache.

First prepare the reviewed npm lock in a private directory. Only the two
pinned npm metadata files go into this container. Install scripts stay
disabled. A preliminary refresh under npm 11.6.2 left the optional
`@emnapi` tree inconsistent for the image's `npm ci`. The following command
uses the image version and a fixed registry cutoff. Review the diff before
using the result. The runner checks the SHA-256 digest and refuses drift.

```bash
pnpm install --frozen-lockfile
pnpm build
set -eo pipefail
tmp=$(mktemp -d)
pin=bdb82ed7a8527830f67c11cd9964d57386f30d97
node_image=mirror.gcr.io/library/node@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
curl -qfsSL "https://codeload.github.com/ixartz/Next-js-Boilerplate/tar.gz/$pin" |
  tar -xzf - -C "$tmp" --strip-components=1 "Next-js-Boilerplate-$pin/package.json" "Next-js-Boilerplate-$pin/package-lock.json"
tar -C "$tmp" -cf - package.json package-lock.json |
  docker run --rm -i --user node --cap-drop=ALL --security-opt=no-new-privileges --memory=1g "$node_image" sh -ec '
    cd /tmp
    tar xf -
    npm install --ignore-scripts --package-lock-only --no-audit --no-fund --before 2026-12-28T00:00:00Z >&2
    npm ci --dry-run --ignore-scripts --no-audit --no-fund >/dev/null
    cat package-lock.json
  ' > "$tmp/reviewed-lock.json"
sha256sum "$tmp/reviewed-lock.json"
git diff --no-index "$tmp/package-lock.json" "$tmp/reviewed-lock.json" || test "$?" = 1
```

Continue in the same shell after review. Each output directory must be new.

```bash
bash scripts/benchmark/run.sh --allow-public-builds "$tmp/offline" --comparison "$tmp/reviewed-lock.json"
bash scripts/benchmark/run.sh --allow-public-builds "$tmp/db" --postgres
node scripts/benchmark/compare.mjs "$tmp/offline/results.json" "$tmp/db/postgres.json" \
  "$(git rev-parse HEAD)" > "$tmp/comparison.json"
pnpm exec vitest run --dir test benchmark
```

For the recorded run we split the offline pins between two isolated
builders and reran both ixartz variants with the reviewed lock. The
commands above run the same cases sequentially. Every variant starts
from a fresh extraction. BuildKit can reuse layers. The original source
and manifest receive no configuration edits. Both passes use synthetic
public inputs and the same dependency proxy. An early pilot inherited
umask 077, which made Spliit's public files unreadable to the runtime user.
We discarded that pilot and reran the matrix with umask 022 inside private
directories. Both Spliit runs then passed.

The [scorer](../../scripts/benchmark/compare.mjs) matches all ten full
revisions, rechecks image eligibility and keeps offline controls separate.
Publish only the sanitized comparison. Raw logs and intermediate CLI output
may contain secrets. The runner removes its test containers, networks,
images and builder. Remove private outputs when finished.
