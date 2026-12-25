# Epsylon 0.6 on the ten public apps from #182

On 2026-12-25 we reran the [0.5 sample](./public-apps-0.5.md) at the same
revisions for [#192](https://github.com/Pretorya/Epsylon/issues/192).
Two images built with the generated files, up from zero. In two other apps
`plan` now stops before an install or build script changes the database.
Six builds still fail. No public sample was deployed.

## Method

1. Download the source archive at each commit into a fresh directory.
2. Run `init --json`, `plan --json` and `check --json` with that directory
   as `--cwd`. For rallly, first list the apps at the workspace root, then
   run all three commands in `apps/web`. Leave `epsylon.yaml` untouched.
3. Use standalone output in Next.js. For rallly, enable
   `NEXT_PUBLIC_SELF_HOSTED=true` and set `outputFileTracingRoot` to the
   workspace root. Give the other generated public build arguments
   `https://example.invalid`. Supply no real credentials.
4. When planning succeeds, run
   `docker compose --project-directory . -f .epsylon/docker-compose.yml build app`
   at the clone root. For rallly, use `apps/web/.epsylon/docker-compose.yml`.
   Keep the repository's scripts, lockfiles and generated Dockerfile.
5. Start successful images with `--network none` and request `/` inside the
   container without following redirects. This checks startup only.

## Results

The 0.5 column gives the first failure before the manual workarounds in #182.
The three numbers are 0.6 exit codes in the order `init / plan / check`.

| Repository at the tested commit | 0.5 first failure | 0.6 exits | 0.6 image or stopping point |
| --- | --- | --- | --- |
| [nextjs/saas-starter](https://github.com/nextjs/saas-starter/tree/6e33e58b1e55) | pnpm build-script approvals | 0 / 0 / 1 | Install succeeds. Collecting Stripe checkout page data needs `POSTGRES_URL`. |
| [vercel/chatbot](https://github.com/vercel/chatbot/tree/a8989b522fa3) | Missing workspace file | 0 / 0 / 1 | Builds. HTTP 307. The app's custom migration wrapper skips migrations without `POSTGRES_URL`. |
| [ixartz/Next-js-Boilerplate](https://github.com/ixartz/Next-js-Boilerplate/tree/bdb82ed7a852) | Stale npm lockfile | 0 / 0 / 1 | `npm ci` still rejects the lockfile. Two lockfiles trigger a warning. |
| [spliit-app/spliit](https://github.com/spliit-app/spliit/tree/f293974bb3f0) | Prisma schema missing during install | 0 / 1 / 1 | No image. Split `migrate deploy` out of `postinstall` first. |
| [prisma/nextjs-prisma-postgres-demo](https://github.com/prisma/nextjs-prisma-postgres-demo/tree/46c82a2d4205) | Prisma schema missing during install | 0 / 0 / 0 | Client generation succeeds. Prerendering needs `DATABASE_URL`. |
| [umami-software/umami](https://github.com/umami-software/umami/tree/71b7be542490) | Wrong pnpm version | 0 / 0 / 0 | Install succeeds. The app's `check:env` needs `DATABASE_URL`. |
| [boxyhq/saas-starter-kit](https://github.com/boxyhq/saas-starter-kit/tree/abc9b686823c) | `prisma db push` during build | 0 / 1 / 1 | No image. Remove the schema push from the build and supply a reviewed migration history. |
| [mickasmt/next-saas-stripe-starter](https://github.com/mickasmt/next-saas-stripe-starter/tree/c6df229ae73c) | pnpm build-script approvals | 0 / 0 / 1 | Builds. HTTP 200. |
| [lukevella/rallly](https://github.com/lukevella/rallly/tree/969fc6ecdbf2) | Root refused, no lockfile in app | 0 / 0 / 1 | Discovery lists `apps/landing` and `apps/web`. Workspace install succeeds. The app build cannot resolve the generated Prisma client. |
| [shadcn-ui/taxonomy](https://github.com/shadcn-ui/taxonomy/tree/298a8857c712) | Incompatible pnpm lockfile | 0 / 0 / 1 | Install succeeds. Environment validation fails. MySQL is detected and managed Postgres is off. |

In 0.5, `check` exited 1 for chatbot and taxonomy. With 0.6 the same two
and six additional apps report a failed `third-party-data-eu` warning
(`partial`). Matching an SDK says nothing about the actual region. Two apps
with a passing check still fail to build. For the two blocked plans, static
checks needing generated files are unverifiable.

The first 0.6 pass also flagged the generated
`${DATABASE_URL_UNPOOLED:-${DATABASE_URL}}` on next-saas-stripe-starter.
After fixing the secret detector we reran `check` on all ten apps.
The table includes that fix. A literal fallback is still flagged.
