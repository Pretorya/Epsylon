# Epsylon 0.9 on ten public Next.js applications

[Results and full revisions](public-apps-0.9.json) ·
[Source pins](../../scripts/benchmark/apps.json) ·
[0.8 comparison](public-apps-0.8.md) ·
[Database contracts](postgres-0.9.md)

The [#286 and #288 follow-up](repair-downloads-0.9.md) verifies a reviewed
npm repair after manually isolating the ixartz npm inputs. It also tests
`build --artifact-proxy` on a cold internal builder with an explicit
allowlist and base image mirror. The Prisma demo retains manual standalone
and rendering changes. These experiments do not change the assisted score.

## Scorecard

One application built without hand editing after a reviewed Epsylon
change. The Stripe starter gained standalone output and returned HTTP 200.
None built untouched. The other five reviewed edits removed one obstacle
each, leaving migration checks, install errors, network restrictions or
missing build inputs. The three mode counts overlap and must stay separate.

| Measure, out of ten | 0.8 | 0.9 goal | 0.9 observed |
| --- | ---: | ---: | ---: |
| Initialized in every mode | 10 | 10 | 10 |
| Untouched images | 0 | 1 | **0** |
| Assisted images | — | 4 | **1** |
| Configured images | 8 | 8 | 8 |
| Expected HTTP outcomes | 7 | 8 | **7** |
| Verified PostgreSQL migrations and reads | 4 | 6 | 6 |

| Application | Untouched | Assisted | Configured | Configured offline `/` | Counted response | Verified migrations |
| --- | --- | --- | --- | ---: | --- | ---: |
| SaaS starter | Failed | Failed | Built | 200 | 200 with Postgres | 1 |
| Chatbot | Blocked | Blocked | Built | 307 | Guest redirect with Postgres | 1 |
| ixartz | Blocked | Failed | Built | 200 | 200 with Postgres | 1 |
| Spliit | Blocked | Failed | Built | 200 | 200 with Postgres | 28 |
| Prisma demo | Failed | Failed | Built | 500 | — | — |
| Umami | Blocked | Blocked | Built | 500 | 200 with Postgres | 27 |
| BoxyHQ | Blocked | Blocked | Blocked | — | — | — |
| Stripe starter | Failed | Built | Built | 200 | 200 offline | — |
| Rallly | Failed | Failed | Built | 500 | Login redirect with Postgres | 186 |
| Taxonomy | Failed | Failed | Failed | — | — | — |

Blocked means the migration guard stopped the plan before Docker ran.
Five ordinary roots and two expected redirects account for the seven
HTTP outcomes. The offline controls alone returned four 200s and one
307. Rallly served the expected login redirect in an HTTP 200 stream.
Chatbot and ixartz gained database evidence over 0.8, but both already
had an accepted offline response. No configured image or offline status
regressed. An eighth response still requires resolving a remaining
application dependency. The Prisma demo returned 500 without Accelerate,
BoxyHQ retained its schema push and Taxonomy's Prisma 4.13.0 client
could not load `libssl.so.1.1` on Alpine after environment validation.

## What each pass allows

We used the [same ten commits as 0.8](public-apps-0.8.json). Each pass
extracts a fresh copy from a commit archive, verifies its root against the full SHA and runs `init`. The
runner compares a digest of paths, permissions, contents and symbolic
links across all three post-init trees, including workspace siblings and
`epsylon.yaml`. Only the generated `.epsylon` directory is excluded.
Layer reuse is allowed. Each score has a denominator of ten.

- **Untouched** (`original` in JSON) uses the source, fresh manifest and
  default plan. Run `check` separately. A finding there does not determine
  whether Docker built an image.
- **Assisted** permits only the [reviewed proposals](../../scripts/benchmark/assisted.mjs)
  returned by the real CLI. Request `fix` and `fix --migrations`. For a
  preview, match the exact diff, apply the returned ID in that checkout,
  verify the applied ID and diff, and check that only the approved file
  changed. Verify the resulting tree again after planning. A manual or
  unchanged outcome authorizes no edit. The four no-op cases had no
  approval and no image success. No empty edit counts as assistance.
- **Configured** starts over and allows the [manual steps](../../scripts/benchmark/configure.mjs)
  below. It uses the approved standalone edits where available. Database
  controls use their own configured checkouts, including the two extra
  query routes. They cannot change any of the three image scores.

Shared inputs are synthetic. Supply `https://example.invalid` for declared
public variables. Only variables already marked for build receive a
build value, using a local dummy database URL, invalid-domain URL or
email, or random bytes as appropriate. Pass server values through BuildKit
secrets, public values as arguments and a synthetic build ID when needed.
The same dependency proxy and mirrored base images apply to all modes.
Declaring a new build secret, fixing a lock, opting in to proxy-aware
Node fetch, using a provider-shaped value or changing application behavior
is a configured override. Taxonomy's MySQL URL, the GeoLite opt-out,
Clerk settings and Rallly host settings apply only to configured runs.

An image needs a successful plan and build, the reviewed migrator command
when applicable, no outstanding migration risk and no skipped migration.
`plan` refusals stop the build. The [next start experiment](next-start-0.9.md)
is excluded. The build score says nothing about database availability.

## Application changes and blockers

| Pin | Assisted result | Configured changes beyond the default plan |
| --- | --- | --- |
| nextjs/saas-starter | Standalone approved. Build still needs `POSTGRES_URL`. | Standalone, request-time Stripe pricing, synthetic `POSTGRES_URL` and `STRIPE_SECRET_KEY`. The connected pass adds a users read through the app's Drizzle client. |
| vercel/chatbot | Standalone approved. Conditional migration remains blocked. | Standalone, replace the conditional build hook with the reviewed Drizzle job. The connected pass adds a route calling `getUser` with a missing synthetic email. |
| ixartz/Next-js-Boilerplate | Approved split leaves `run-s build:next`. Frozen install rejects Next 16.4.6 in the lock for 16.5.0. | Set standalone on the base config, separate the Drizzle job, run `next build`, review the regenerated lock and keep `npm ci`. Supply synthetic Clerk keys, info logging and `DATABASE_URL`. Leave optional Better Stack inputs unset in the connected control. |
| spliit-app/spliit | Approved removal of the install hook and preservation of Prisma generation. Build validation still requires `POSTGRES_URL_NON_POOLING`. | Separate Prisma job, generate before build, add `DATABASE_URL` fallback, declare synthetic pooled and non-pooled URLs. |
| prisma/nextjs-prisma-postgres-demo | Standalone approved. SWC fetch fails on the restricted network. | Standalone, opt in to the proxy for Node fetch, render `/` and `/posts` at request time. No recorded migration history. Accelerate still required. |
| umami-software/umami | No edit. Conditional migration blocked. | Separate Prisma job, remove `check:db` from build, set `DATABASE_URL` and skip optional GeoLite. Add a disposable runtime secret in the connected control. |
| boxyhq/saas-starter-kit | No edit. Direct schema push blocked. | Keep the blocker in every pass. No database or image run. |
| mickasmt/next-saas-stripe-starter | Standalone approved in the plugin config. The untouched runner could not copy the missing standalone directory. | Only the standalone edit. Its Neon WebSocket dependency excludes the local database profile. |
| lukevella/rallly | No edit. Environment validation rejects missing `DATABASE_URL`. | Set workspace tracing, self-hosting and a bare cookie domain. Declare synthetic database URL, password and support email. Keep the filtered workspace Prisma deployment job. |
| shadcn-ui/taxonomy | No edit. Authentication and database inputs missing. | Standalone, synthetic build inputs and MySQL URL. MySQL excludes it from the PostgreSQL profile. |

## Fixed response contracts

Use the [0.8 root expectations](public-apps-0.8.md#scorecard) and
[reviewed PostgreSQL probes](../../scripts/benchmark/postgres.mjs).
Expect HTTP 200 on `/` except for Chatbot (307 to `/api/auth/guest`)
and Rallly (307 to `/login` or a 200 carrying the matching Next.js
redirect). Count these as redirects separately. Never follow a redirect
to obtain a 200. One passing connected check takes precedence over the
configured offline control. An offline 500 remains in the evidence.

Use a new private PostgreSQL 18 instance and isolated bridge per supported
app. Require a reviewed SQL digest, a successful migration job, the exact
completed history count and a matching query from the application role
after resetting query statistics. Validate the response body and status
for the reviewed route, including Umami's intentional 404 for a missing
share. A healthy root alone cannot earn database credit. See the
[profile details](postgres-0.9.md) for all operations and paths.

## Reproduce

The 2026-12-31 UTC run used CLI sources at
[851a4d4c2a2b99c1f3ff3756e752b5c7da831224](https://github.com/Pretorya/Epsylon/commit/851a4d4c2a2b99c1f3ff3756e752b5c7da831224)
with the scripts in this checkout. The development version still reads
0.8.0. Linux amd64, Node 24.12.0, pnpm 10.33.0, Docker 29.4.2,
Buildx 0.33.0 and a 14 GiB builder. The CLI sources must match the
recorded revision. Remote packages, image tags and network conditions
can change.

Use an isolated Linux Docker host without production access, an SSH agent
or private registry credentials. Dependency scripts run inside Docker.
Follow the [0.8 lock procedure](public-apps-0.8.md#reproduce) through
the diff review using the pinned Node image and registry cutoff. The
runner requires SHA-256
`90f5e2857d65f70af5beff5ce4df90f3e32050d14ff46282f5954f682fb1d90e`.
Continue in that shell with the same private `tmp` directory.

```bash
set -eo pipefail
pnpm build
export EPSYLON_IXARTZ_LOCK="$tmp/reviewed-lock.json"
bash scripts/benchmark/run.sh --allow-public-builds "$tmp/tri" --matrix "$EPSYLON_IXARTZ_LOCK"
bash scripts/benchmark/run.sh --allow-public-builds "$tmp/pg" --postgres
node scripts/benchmark/matrix.mjs "$tmp/tri" "$tmp/pg/postgres.json" \
  "$(git rev-parse HEAD)" > "$tmp/comparison.json"
pnpm exec vitest run --dir test benchmark
```

The opt-in runner uses an internal BuildKit network with the
[HTTPS allowlist](../../scripts/benchmark/proxy.mjs), then disables
external access for application and database probes. Use fresh output
directories. For a single diagnostic replay, append an owner/repository
after the lock path. Publish only the reviewed comparison JSON. Keep raw
build logs, input values and CLI envelopes private. Verify cleanup and
remove the temporary directory after review.

A restart interrupted the first run. We removed its abandoned builders and
repeated both profiles. The first complete source check also caught a
directory-derived project name in the unnamed SaaS starter. The runner now
uses separate parent directories with a common checkout basename. We reran
all three SaaS modes with this layout. Their initial digests match and
their build outcomes were unchanged. The other nine pins already had
matching initial digests.

While adding the single-pin option, we changed the Bash launcher on disk
during the full runs. Both Node processes completed their measurements.
Bash then attempted to read a fragment of the final command and exited
with an error. We checked all 30 image records, all ten database records
and cleanup independently. The complete PostgreSQL JSON matched the
[earlier six-profile result](postgres-0.9.json) byte for byte. The final
launcher completed both the three-mode SaaS replay and its PostgreSQL
control with zero exit status. Leave the scripts unchanged during a run.
