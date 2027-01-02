# 0.9.1 release assessment on ten public Next.js applications

**Recommendation for #302 — hold the release against the four-image target.**
Three applications build with reviewed fixes. Proceed with an experimental
local-build patch only if the release decision explicitly accepts 3/10 or
a fourth reviewed build passes a fresh replay. Keep the 0.9.0 publication
in #277 separate. This assessment changes no package version or release tag.

[Per-pin evidence](public-apps-0.9.1.json) · [Application revisions](../../scripts/benchmark/apps.json) · [Published 0.9.0 control](public-apps-0.9.md)

| Measure, out of ten | Published 0.9.0 | 0.9.1 replay | Assessment |
| --- | ---: | ---: | --- |
| Initialized in all four current modes | 10 (three modes) | 10 | Baseline held |
| Untouched images | 0 | 0 | Stretch goal 1 missed |
| Assisted images | 1 | 3 | Target 4 missed with expanded approvals |
| Automatic images | — | 1 | Exploratory range 1–3 |
| Configured images | 8 | 8 | Baseline held |
| Expected HTTP outcomes | 7 | 7 | Baseline held, stretch goal 8 missed |
| PostgreSQL migrations and reads verified | 6 | 6 | Baseline held |

## What worked

Each column starts from a new extraction of the same commit. Count an
application once per column. A block stops before Docker. The last three
columns use configured runs. A dash means no qualifying observation.

| Application | Untouched | Assisted | Automatic | Configured | Offline GET / | Counted HTTP | Migrations |
| --- | --- | --- | --- | --- | ---: | --- | ---: |
| SaaS Starter | Failed | Failed | Failed | Built | 200 | 200 with PostgreSQL | 1 |
| Chatbot | Blocked | Built | Blocked | Built | 307 | Guest redirect with PostgreSQL | 1 |
| ixartz | Blocked | Failed | Blocked | Built | 200 | 200 with PostgreSQL | 1 |
| Spliit | Blocked | Built | Blocked | Built | 200 | 200 with PostgreSQL | 28 |
| Prisma Demo | Failed | Failed | Failed | Built | 500 | — | — |
| Umami | Blocked | Blocked | Blocked | Built | 500 | 200 with PostgreSQL | 27 |
| BoxyHQ | Blocked | Blocked | Blocked | Blocked | — | — | — |
| Stripe Starter | Failed | Built | Built | Built | 200 | 200 offline | — |
| Rallly | Failed | Failed | Blocked | Built | 500 | Login redirect with PostgreSQL | 186 |
| Taxonomy | Failed | Failed | Blocked | Failed | — | — | — |

The replay retained every previously counted image, configured offline
status, accepted HTTP result and PostgreSQL read. The separate `check`
command exited 0 on Prisma Demo and Umami and 1 on the other eight pins,
including the three assisted successes. Those two zero exits match the
published control and differ from the all-1 [#292 run](assisted-0.9.1.json).
A finding requires review independently of the image result.

## Why the scores differ

- **Untouched.** Run `init`, `plan` and `check` with no approvals. Migration
  guards stopped Chatbot, ixartz, Spliit, Umami and BoxyHQ. Stripe Starter
  lacked standalone output. SaaS Starter lacked `POSTGRES_URL`, Prisma Demo
  could not download SWC, and Rallly and Taxonomy failed input validation.
- **Assisted (#292).** The published pass allowed at most one fix per
  application. Replay the [expanded sequence](assisted-0.9.1.md) with
  fresh preview IDs and exact diffs. The Fumadocs standalone edit still
  works for Stripe Starter. Spliit adds a Prisma hook split and two private
  inputs. Chatbot adds standalone output and two approvals to move its
  existing conditional wrapper to a job. Stripe Starter and Spliit returned
  200 offline. Chatbot returned 307 to `/api/auth/guest`. Three pins had
  no approved edits. The gain of two reflects the protocol change.
- **Automatic (#293–#296).** Run `build --auto` immediately after `init`.
  [Temporary copies](auto-workspace.md) allow recognized standalone
  edits only. Five migration refusals and two unsupported configurations
  (Rallly and Taxonomy) precede Docker. Three temporary edits led to one
  inspected image and two failures (SaaS Starter and Prisma Demo).
  [This mode](automatic-0.9.1.md) has no HTTP or database score. Its one
  success overlaps with the assisted set.
- **Configured.** Preserve the [manual controls](../../scripts/benchmark/configure.mjs),
  including rendering, workspace tracing, input formats, dependency proxy
  use, lock repair and separate migration jobs. The source digests and
  approved settings match 0.9.0. None of those interventions earns
  assisted or automatic credit.

### Why there was no fourth assisted image

The [#300 investigation](https://github.com/Pretorya/Epsylon/blob/a1245f2099016d0380986a124e5c8476379cd1af/docs/spikes/fourth-image-0.9.1.md)
tested extra input approvals on three of the seven failures. None built.
Those retries stay outside the ten-pin score.

| Pin | Remaining obstacle |
| --- | --- |
| SaaS Starter | After approving the database and Stripe inputs, prerendering `/pricing` contacts Stripe on the isolated network. Request-time pricing changes cache behavior. |
| ixartz | Frozen npm install rejects Next 16.4.6 in the lock against 16.5.0 in the manifest. Extra inputs cannot repair it. Competing locks require a manager decision. |
| Prisma Demo | Fetching SWC fails during build. The configured proxy and two rendering edits are manual. |
| Umami | A conditional database check combines environment, version and migration checks. Moving it safely requires preserving failure behavior. |
| BoxyHQ | The build invokes `prisma db push`. Keep the guard until reviewed migration history and an equivalent job exist. |
| Rallly | Shared defaults fail the bare domain and boolean checks. An additional optional API URL fails parsing. Tracing and self-hosting settings require workspace review. |
| Taxonomy | Environment validation fails. Further approvals expose the missing `libssl.so.1.1` for the Prisma engine. The configured build also fails there. |

### Why seven applications met their HTTP contract

Of the four offline 200s and Chatbot’s expected 307, four applications
also passed with PostgreSQL. Umami needs a runtime `APP_SECRET` and Rallly needs PostgreSQL.
Both returned 500 in the offline control. Rallly streamed the expected
login redirect in a 200 response. Stripe Starter supplies the only
offline-only success. Prisma Demo's configured image returns 500 without
Accelerate. The [#298 runtime check](page-failures-0.9.1.md) also rejected
a direct PostgreSQL URL. BoxyHQ and Taxonomy lack a configured image.

The [database protocol](postgres-0.9.md) uses fresh configured copies,
PostgreSQL 18 on tmpfs, separate jobs and 244 confirmed migrations across
six databases. It requires a matching application-role read after resetting
statement statistics. SaaS Starter and Chatbot use benchmark-only routes.
Umami's probe expects a 404 after a database lookup. The JSON records the
path, status and operation separately from the root. No database score
is claimed for missing migration history (Prisma Demo), schema push
(BoxyHQ), Neon WebSockets (Stripe Starter) or MySQL (Taxonomy).

## Remaining 0.10.0 work

Prioritize explicit [workspace inputs and tracing](rallly-0.9.1.md) (#297),
package manager selection and [complex migration reviews](remaining-blockers-0.9.1.md)
(#299). Review deployment integration, platform images, SWC and Prisma
dependencies, request-time rendering and cache semantics separately.
Keep the [#301 operator guidance](https://github.com/Pretorya/Epsylon/pull/310)
with the experimental command. No remote deployment, upgrade or live
service was exercised.

## Reproduce and inspect

The CLI came from `8716876370be2cb91d085fa94f9c50897bda81cc` on
`dev` with package version 0.9.0. Use the scripts alongside this report.
The integration check applied #310 (`5152792`) and #311 (`a1245f2`)
in a temporary tree. Both affect only documentation, benchmarks or tests.
The compiled CLI trees and rescored JSON were byte-identical. Lint,
typecheck, tests with coverage (1,159 passed, 3 skipped) and build passed
in that tree.

Use a disposable Linux amd64 Docker host without production routes,
credentials or private registries. Public dependency scripts execute in
Docker. The run used Node 24.12.0, pnpm 10.33.0, Docker 29.4.2 and Buildx
0.33.0. Allow 14 GiB per builder and cache space. Remote tags and registry
contents may drift. Start in a clean checkout and use the first shell
block of the [lock review](public-apps-0.8.md#reproduce) to prepare
`$tmp/reviewed-lock.json`. Its SHA-256 must match
`90f5e2857d65f70af5beff5ce4df90f3e32050d14ff46282f5954f682fb1d90e`.

```bash
set -euo pipefail
revision=8716876370be2cb91d085fa94f9c50897bda81cc
git diff --exit-code "$revision" -- src rules package.json pnpm-lock.yaml tsconfig*.json
pnpm lint
pnpm typecheck
pnpm test
pnpm build
export EPSYLON_IXARTZ_LOCK="$tmp/reviewed-lock.json"
out=$(mktemp -d)
run_profile() {
  local profile=$1
  shift
  bash scripts/benchmark/run.sh --allow-public-builds "$out/$profile" "$@" >"$out/$profile.log" 2>&1
  touch "$out/$profile.clean"
}
run_profile controls --controls "$EPSYLON_IXARTZ_LOCK"
run_profile assisted --assisted
run_profile auto --automatic
run_profile pg --postgres
node scripts/benchmark/release.mjs "$out" "$revision" > "$out/assessment.json"
diff -u docs/spikes/public-apps-0.9.1.json "$out/assessment.json"
```

The recorded profiles overlapped in time on separate internal BuildKit
builders. Sequential runs reduce memory use. Untouched and configured
share a builder with fresh source trees and may reuse layers. The
allowlisted dependency proxy is separate from network-disabled startup
probes and disposable internal database bridges. A Rallly archive fetch
timed out in the first automatic attempt. The entire automatic pass ran
again on a new builder with a ten-minute archive timeout. Docker limits
and application settings stayed unchanged.

### Safety and cleanup

- All 40 scored post-init digests match their pins across modes, including
  permissions, links and workspace siblings. The controls recheck source
  after building. Assisted edits match the reviewed chain. Automatic
  builds verify the complete original and empty temporary workspace.
- Only synthetic inputs were supplied. The [scorer](../../scripts/benchmark/release.mjs)
  scans private profiles for 24-byte hex inputs, credential URLs, bearer
  tokens, private-key headers and logged migration skips. It requires a
  log for each attempted build and emits selected fields only. No matches were
  found. Pattern checks cannot rule out every encoding or application leak.
- Mark a profile clean only after the launcher exits successfully.
  It removes the builder, proxy, containers, networks, images and working
  directory. A final Docker inventory found no benchmark builders,
  containers, volumes, networks or image tags. Both automatic image IDs
  were absent, including the one from the interrupted attempt. Keep logs
  private and discard temporary output and lock copies after review.
