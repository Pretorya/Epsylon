# Golden fixtures

Synthetic user repositories for detector and `init` contract tests (ADR-0004).
Only `next-prisma` is installable. These fixtures are excluded from the CLI build and package.
`tsconfig.json` and Biome ignore this directory.

`init` is not run in place. None of the source trees contain `epsylon.yaml`.
The [upgrade samples](upgrades/) store separate snapshots for tests in
temporary copies. They were generated from the `v0.5.0` and `v0.6.0` tags
using the corresponding CLI's `init --target` and manifest writer with
synthetic user settings and saved resource IDs. Keep them in their original
format. See the [0.7 runbook](../../docs/dogfood/0.7-runbook.md#upgrade-checks-221)
for the source mapping and expected changes.

Package manager comes from the lockfile. `next` version comes from
`package.json` `dependencies.next`. `.env.example` lists names only.

| Fixture | Next | Manager | What it is for |
| --- | --- | --- | --- |
| `next-postgres-vercel-minimal` | 15.1.0 | pnpm | In-scope stack: Next.js, Postgres, env names, empty Vercel project |
| `next-edge-middleware` | 15.2.0 | npm | Edge route, middleware, `next/image`, ISR, redirects, headers and rewrites |
| `next-isr` | 15.2.0 | npm | App and Pages Router ISR alongside SWR options and a public service worker |
| `next-vercel-kv-blocking` | 15.0.0 | yarn | `@vercel/kv` (blocking) and `@vercel/analytics` (advisory), plus a cron |
| `next-vercel-blob` | 15.1.0 | npm | `@vercel/blob` (blocking), to move to S3-compatible object storage |
| `next-prisma` | 16.5.0 | npm and pnpm | Two lockfiles for manager selection. Compose tests each separately with a Prisma 6 postinstall and a live Postgres query |

There is no non-Next.js fixture. Unsupported-stack cases belong with the stack detector.

## next-postgres-vercel-minimal

Happy path for `init` (ADR-0004 success criteria).

- `pg` dependency, `lib/db.ts` reads `process.env.DATABASE_URL`
- `.env.example`: `DATABASE_URL`, `POSTGRES_URL`, `NEXT_PUBLIC_APP_URL`
- `vercel.json` is `{}`: no crons, redirects, headers, or `@vercel/*` packages
- No `middleware.ts`, no edge runtime, no `next/image`, no `revalidate`, no `unstable_cache`

Intended signals: `stack.framework` `nextjs`, `nextVersion` `15.1.0`, `packageManager` `pnpm`, `database.postgres.detected` true.

## next-prisma

`postinstall` runs `prisma generate` with `prisma/schema.prisma` before the
Next.js build. Keep both lockfiles for the multiple-lockfile warning.
`pnpm test:compose` copies one at a time into a temporary project and calls
`/api/health` on each standalone image. The query needs no tables or migrations.

## next-edge-middleware

Edge and routing, without Postgres or vendor packages.

- `middleware.ts` at the fixture root
- `app/og/route.ts` contains `export const runtime = "edge"`
- `app/page.tsx` imports `next/image` and exports `revalidate`
- `lib/posts.ts` calls `unstable_cache`
- `vercel.json` has one redirect (`/old` → `/new`), one `X-Frame-Options` header, and one rewrite (`/blog/:slug` → `/posts/:slug`)
- No cron, no `.env.example`, no `pg`, no `@vercel/*`

Intended signals: `edge.middleware` true, `edge.edgeRoutes` includes `app/og/route.ts`, `images.usesNextImage` true, `cache.unstableCache` true, `cache.isrSignals` includes `app/page.tsx`, routing copied from `vercel.json`, `database.postgres.detected` false.

## next-vercel-kv-blocking

Vendor services that the runbook must treat differently (ADR-0006).

- `@vercel/kv` and `@vercel/analytics`
- `app/layout.tsx` renders `@vercel/analytics/react`
- `app/api/cron/route.ts` reads `process.env.KV_REST_API_TOKEN`
- `.env.example`: `KV_URL`, `KV_REST_API_URL`, `KV_REST_API_TOKEN`, `KV_REST_API_READ_ONLY_TOKEN`
- `vercel.json` has one cron, path `/api/cron`, schedule `0 0 * * *`
- No Postgres, no middleware, no edge runtime, no redirects or headers

Intended signals: `vendorServices` contains `@vercel/kv` with `impact: blocking` and `@vercel/analytics` with `impact: advisory`, and the cron above. `projectDetected` may be true from `vercel.json` even when a tree has no `@vercel/*` dependency; this fixture has both.

## next-vercel-blob

Object storage on Vercel, to move to an S3-compatible bucket in the EU (#142).

- `@vercel/blob`, called with `put` in `app/api/upload/route.ts`, which reads `process.env.BLOB_READ_WRITE_TOKEN`
- `.env.example`: `BLOB_READ_WRITE_TOKEN`
- `vercel.json` is `{}`; `package-lock.json` selects npm
- No Postgres, no cron, no middleware

Intended signals: `vendorServices` contains `@vercel/blob` with `impact: blocking`; `init` then declares the `S3_*` variables and `compliance.objectStorage.region: null`.

## taxonomy-prisma

Static diagnostic fixture for #237 based on [Taxonomy at 298a885](https://github.com/shadcn-ui/taxonomy/tree/298a8857c712).
The reduced pnpm 6-format lock records the Prisma 4.13 resolutions. The
schema retains MySQL and the default native target. Use it with `doctor`
only. The lock omits unrelated packages and cannot install the app.
