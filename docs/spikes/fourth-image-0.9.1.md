# Can a fourth application build with reviewed fixes?

**The assisted result remains 3/10.** At CLI revision
`8716876370be2cb91d085fa94f9c50897bda81cc`, Stripe Starter and Spliit
returned HTTP 200 offline. Chatbot returned the expected guest redirect
(307). The three additional attempts below built **0/3** images. These
are repeat attempts on the same pins, so the denominator stays ten.
PostgreSQL was outside this investigation.

We replayed the [#292 sequence](assisted-0.9.1.md) on fresh archives of
the [ten pins](../../scripts/benchmark/apps.json). All ten initial trees
and reviewed source digests matched. Eight plans passed. Two migration
guards stopped work before Docker. The three successful images still
have independent `check` findings.

## Where the most promising builds stop

| Application | Approved sequence and first failure | What the configured control adds |
| --- | --- | --- |
| Rallly | In `apps/web`, approve DATABASE_URL, SECRET_PASSWORD and SUPPORT_EMAIL separately. Environment validation rejects the generic URLs used for NEXT_PUBLIC_COOKIE_DOMAIN and NEXT_PUBLIC_SELF_HOSTED. | A bare cookie domain, explicit self-hosting mode, workspace tracing root and a separate workspace database job. The [configured run](rallly-0.9.1.md) needed PostgreSQL for HTTP 200. |
| ixartz | Move the Drizzle hook to the existing job. `npm ci` rejects Next.js 16.4.6 in the lock because the manifest requests 16.5.0. | Select npm over Bun, refresh the lock, enable standalone in a wrapped config, supply Clerk and logging settings and grant two private inputs. The [isolated npm repair](repair-downloads-0.9.md) requires a manual manager choice. |
| SaaS Starter | Enable standalone, approve POSTGRES_URL and STRIPE_SECRET_KEY. Collection proceeds, then prerendering `/pricing` produces StripeConnectionError on the isolated network. | The [configured control](public-apps-0.9.md) changes the page to request-time rendering. That moves the dependency to runtime. No additional input proposal addresses the network call. |

## Three additional attempts

We ran `fix --build-inputs` after the reviewed steps on the seven failed
pins. Only three had further private input proposals. Each experiment
started from a fresh archive, replayed the original steps and added only
the exact additional approvals in [assisted.mjs](../../scripts/benchmark/assisted.mjs).
The [JSON report](assisted-candidates-0.9.1.json) records the source digests,
diffs, approval IDs and outcomes. Only synthetic values were used. This
experiment does not recommend granting all these inputs to a real build.

| Application | Extra approvals | Result |
| --- | --- | --- |
| ixartz | CLERK_SECRET_KEY and DATABASE_URL | Same npm EUSAGE mismatch before the build script. Neither approval can change the lock. |
| Rallly | API_BASE_URL | The default synthetic string fails URL parsing in `rewrites()` before public validation. The app skips that branch when the variable is absent. Leave the optional endpoint unset unless the operator chooses it. |
| Taxonomy | Twelve private inputs, one proposal per name | Environment validation passed. During static generation the Prisma engine could not load `libssl.so.1.1`. The current CLI also cannot add standalone to the Contentlayer wrapper. |

## Remaining pins and follow-up for 0.10.0

- **Prisma Demo** received standalone output. SWC download failed with
  a registry lookup error. The [proxy control](repair-downloads-0.9.md)
  also changes two routes and needs separate network permission. Review
  platform dependencies and the [Accelerate runtime requirement](page-failures-0.9.1.md)
  independently.
- **Umami** retained its conditional connection and database version checks.
  Require evidence that a separate job preserves validation, execution order
  and failure exits. A successful skip cannot authorize rollout.
- **BoxyHQ** retained `prisma db push`. Require reviewed SQL history and
  an equivalent deployment job. Neither [migration refusal](remaining-blockers-0.9.1.md)
  should be bypassed.

Prioritize explicit workspace settings and tracing review for Rallly.
For ixartz, require a deliberate package manager selection before reviewing
a lock repair and wrapper support. Review request-time pricing and caching
with the application owner. For Taxonomy, verify an engine-compatible image
and a narrowly supported Contentlayer edit separately. Keep the existing
input, network and migration guards throughout.

## Reproduce

On a disposable Linux Docker host with the [benchmark isolation
requirements](public-apps-0.9.md), use this branch's scripts and build the
CLI from the measured source. Keep private logs out of the repository.

```sh
set -e
pnpm build
out=$(mktemp -d)
revision=$(git rev-parse HEAD)
bash scripts/benchmark/run.sh --allow-public-builds "$out/base" --assisted
node scripts/benchmark/expanded.mjs "$out/base" "$revision"
bash scripts/benchmark/run.sh --allow-public-builds "$out/extra" --candidates
node scripts/benchmark/expanded.mjs "$out/extra" "$revision" --candidates
```

Append one owner/repository after `--candidates` to investigate one pin.
Scoring requires the full selected set. The launcher uses the same
synthetic defaults, dependency allowlist and image criteria for both runs.
It never calls `build --auto`, changes rendering, isolates a lockfile or
uses configured values. The scorer validates the approved prefix and rejects
extra edits. Neither run changes the [0.9.0 evidence](public-apps-0.9.md).
