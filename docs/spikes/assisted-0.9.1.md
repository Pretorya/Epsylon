# Expanded assisted replay

The expanded pass for #292 built **3 of 10 images**. Each of those images
also met its offline HTTP expectation. The [published 0.9 matrix](public-apps-0.9.md)
still measures **1 of 10** with its original approval set. Both use the same
ten [pinned revisions](../../scripts/benchmark/apps.json). The new pass
incorporates the [reviewed follow-ups](reviewed-fixes-0.9.md) from #285
and #287. It measures explicit approvals, not automatic builds.

## Results in replay order

| Application | Reviewed edits | Image or first blocker | Offline GET / |
| --- | --- | --- | --- |
| mickasmt/next-saas-stripe-starter | Standalone inside the Fumadocs wrapper | Built | 200 |
| spliit-app/spliit | Move Prisma generation to build, remove the install migration, approve both PostgreSQL inputs | Built | 200 |
| vercel/chatbot | Standalone, declare the existing migration wrapper, remove its build invocation | Built | 307 to `/api/auth/guest` |
| nextjs/saas-starter | Standalone and two private build inputs | Prerendering `/pricing` tries to reach Stripe | — |
| ixartz/Next-js-Boilerplate | Remove the build migration | `npm ci` rejects the inconsistent lock | — |
| prisma/nextjs-prisma-postgres-demo | Standalone | Next.js cannot fetch SWC from the registry during build | — |
| umami-software/umami | None | Plan blocks the conditional database check | — |
| boxyhq/saas-starter-kit | None | Plan blocks the migration in the build script | — |
| lukevella/rallly | Three private inputs for `apps/web` | Environment validation rejects the generic URL for `NEXT_PUBLIC_COOKIE_DOMAIN` | — |
| shadcn-ui/taxonomy | None | Environment validation fails while loading Next.js configuration | — |

All ten initializations succeeded. Eight plans passed. The independent
`check` command returned 1 for every pin, including the three working
images. Review findings separately before deploying.

**Database evidence** was outside this pass. The scorer checks generated
migration commands and rejects a logged migration skip. It requires the
reviewed local `tsx` command and original migration file on the Chatbot pin.
Starting an image with networking disabled cannot demonstrate migration
completion or an application read. No historical database results are
carried into this score.

## Approval and isolation rules

Start with a fresh archive per pin. Match the post-init digest against the
original matrix. Verify that each preview leaves the tree unchanged.
For each edit require the reviewed flags, path and diff, a fresh preview ID
and the identical applied ID. Reconstruct the expected file and compare the
actual bytes, modes and neighboring paths, including workspace siblings.
Snapshot again before the next proposal. Reject drift after planning and
checking. The [evidence](assisted-0.9.1.json) records the approval chain
and pin-specific outcomes. IDs are local to a run. Recompute the score
from the ten rows, excluding all three no-op cases even if an image builds.

The builder uses the existing internal network, dependency proxy allowlist
and synthetic defaults. No hand-edited source, regenerated lock, configured
route, special domain or feature flag, extra network permission or live
credential is part of this pass. A successful image requires a BuildKit
load. Probe the container with `--network=none` and redirects disabled.

## Reproduce

Follow the [isolation requirements](public-apps-0.9.md) on a disposable
Linux Docker host. Use a new private output path and keep raw logs and CLI
outputs local. Build the measured CLI revision first and retain the current
benchmark scripts. The recorded CLI revision is
`f910738fd9e5132df38cd6663721580ebd96b049`.

```sh
pnpm build
out="$(mktemp -d)/assisted"
bash scripts/benchmark/run.sh --allow-public-builds "$out" --assisted
node scripts/benchmark/expanded.mjs "$out" "$(git rev-parse HEAD)"
```

Append one `owner/repo` after `--assisted` to investigate a single pin.
Scoring requires the complete set. Keep using `--matrix` with its reviewed
lock for the historical protocol. Run `pnpm vitest run test/benchmark-expanded.test.mjs test/benchmark-matrix.test.mjs`
to verify both checked-in reports without Docker or network access.
