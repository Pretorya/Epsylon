# 0.7 migration detection and workspace Prisma checks

On 2026-12-26 we ran `init --json` and `plan --json` on the ten source
archives pinned in the [0.6 benchmark](public-apps-0.6.md). We selected
`apps/web` for Rallly. No public project was deployed. These targeted
checks for #207 and #208 do not measure the full 0.7 build success rate.

## Install and build hooks

All ten initializations succeeded. Five plans stopped before image creation.
We checked the script paths against the source.

| Project | Evidence | Classification |
| --- | --- | --- |
| [vercel/chatbot](https://github.com/vercel/chatbot/blob/a8989b522fa3/lib/db/migrate.ts) | `build` calls `tsx lib/db/migrate`. The wrapper exits successfully without `POSTGRES_URL` and otherwise calls the Drizzle migrator. | Conditional |
| [ixartz/Next-js-Boilerplate](https://github.com/ixartz/Next-js-Boilerplate/blob/bdb82ed7a852/package.json) | `build` uses `run-s db:migrate build:next`. The first script runs `drizzle-kit migrate`. | Direct |
| [spliit-app/spliit](https://github.com/spliit-app/spliit/blob/f293974bb3f0/package.json) | `postinstall` runs `prisma migrate deploy`. | Direct |
| [umami-software/umami](https://github.com/umami-software/umami/blob/71b7be542490/scripts/check-db.js) | `build` invokes `check:db` through `npm-run-all`. The JS wrapper invokes `prisma migrate deploy` unless disabled. | Conditional |
| [boxyhq/saas-starter-kit](https://github.com/boxyhq/saas-starter-kit/blob/abc9b686823c/package.json) | `build` includes `prisma db push`. | Direct |

The first, second and fourth cases had passed planning in 0.6. For Chatbot
the 0.6 image even started after skipping migrations. The other five plans
still succeed. Static analysis cannot establish what arbitrary shell commands
or dynamically chosen modules will do.

## Rallly image

The [pinned workspace](https://github.com/lukevella/rallly/tree/969fc6ecdbf2)
uses Node 24, pnpm 12.14.0 and Prisma 7.8.0. Its Turbo build depends on
`^db:generate`. A filtered pnpm build alone skips that task. We set
`outputFileTracingRoot` to the workspace root and `NEXT_PUBLIC_SELF_HOSTED=true`
as in 0.6. The build used the root context with
`docker compose --project-directory . -f apps/web/.epsylon/docker-compose.yml build app`.

1. With the previous generator, the workspace installed successfully.
   Turbopack failed to resolve `../generated/prisma/client` in the database
   package.
2. With the new generator, `pnpm --dir ./packages/database exec prisma generate`
   loaded the package configuration and generated the client in
   `./generated/prisma`. Compilation passed. Collecting page data for
   `/api/og-image-poll` failed environment validation. Three server inputs
   were missing, and the sample URL used for `NEXT_PUBLIC_COOKIE_DOMAIN`
   was invalid.
3. For an isolated build only, we set the cookie domain to `example.invalid`
   and opted `DATABASE_URL`, `SECRET_PASSWORD` and `SUPPORT_EMAIL` into
   BuildKit secret mounts. We supplied a loopback URL with no database
   listening, a random throwaway string and a reserved example email.
   The image built and contained `apps/web/server.js`. No production
   credentials, database migrations, or live Rallly requests were involved.

The in-repository pnpm fixture reproduced the original missing import.
Its standalone HTTP route now imports the generated client from a shared
workspace package and issues `SELECT 1` against disposable Postgres.
This tests actual client use separately from Rallly's image build.
