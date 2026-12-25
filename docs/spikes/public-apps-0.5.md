# Spike: Epsylon 0.5 on ten public apps

| | |
| --- | --- |
| **Date** | 2026-12-24 |
| **Status** | None of the ten images builds as generated. Seven build once the gaps below are worked around by hand |
| **Issue** | [#182](https://github.com/Pretorya/Epsylon/issues/182) |
| **Feeds** | [#183](https://github.com/Pretorya/Epsylon/issues/183) (ADR-0013), [#184](https://github.com/Pretorya/Epsylon/issues/184), [#185](https://github.com/Pretorya/Epsylon/issues/185), [#193](https://github.com/Pretorya/Epsylon/issues/193), [#194](https://github.com/Pretorya/Epsylon/issues/194), [#195](https://github.com/Pretorya/Epsylon/issues/195) |

Until now, Epsylon was checked on its own fixtures and dogfood app. This note
runs the published `epsylon@0.5.0` on public repositories, to confirm what 0.6
should contain and in which order.

## Method

1. Shallow clone at the commit below.
2. `init`, `plan`, `check`, with no edit to `epsylon.yaml`.
3. Add `output: "standalone"` to `next.config`, as the documentation asks, in
   the seven apps that did not have it.
4. Build with Docker Compose from the generated files, with the repository root
   as the project directory, as Coolify does. `NEXT_PUBLIC_*` variables got
   dummy values.
5. After a failure, make the smallest change that gets past it, and build again.
6. Start each finished image with `docker-compose.local.yml` and request a few
   pages.

Nothing was deployed. The builds ran in a separate BuildKit builder with 9 GB of
memory, and none was killed for lack of it. Docker Hub images came through
`mirror.gcr.io`.

## The apps

| App | Commit | Next.js | Install | Database |
| --- | --- | --- | --- | --- |
| [nextjs/saas-starter](https://github.com/nextjs/saas-starter) | `6e33e58` | 15.6 canary | pnpm, no version given | Drizzle |
| [vercel/chatbot](https://github.com/vercel/chatbot) | `a8989b5` | 16.2 | pnpm 12.17 | Drizzle |
| [ixartz/Next-js-Boilerplate](https://github.com/ixartz/Next-js-Boilerplate) | `bdb82ed` | 16.5 | npm and Bun lockfiles | Drizzle |
| [spliit-app/spliit](https://github.com/spliit-app/spliit) | `f293974` | 16.3 | npm | Prisma 7 |
| [prisma/nextjs-prisma-postgres-demo](https://github.com/prisma/nextjs-prisma-postgres-demo) | `46c82a2` | 15.1 | npm | Prisma 6, Accelerate |
| [umami-software/umami](https://github.com/umami-software/umami) | `71b7be5` | 16.4 | pnpm 12.3.4, in `engines` | Prisma 7 |
| [boxyhq/saas-starter-kit](https://github.com/boxyhq/saas-starter-kit) | `abc9b68` | 15.5 | npm | Prisma 6 |
| [mickasmt/next-saas-stripe-starter](https://github.com/mickasmt/next-saas-stripe-starter) | `c6df229` | 16.3 | pnpm, no version given | Drizzle, Neon |
| [lukevella/rallly](https://github.com/lukevella/rallly) (`apps/web`) | `969fc6e` | 16.4 | pnpm 12.14, Turborepo | Prisma 7 |
| [shadcn-ui/taxonomy](https://github.com/shadcn-ui/taxonomy) | `298a885` | 13.3 canary | pnpm, no version given | Prisma 4, **MySQL** |

taxonomy is a control: it uses `DATABASE_URL`, but not Postgres.

## Results

`init` and `plan` exit 0 on every app, except `init` at the root of rallly
("This repository is not a Next.js app"). `check` exits 0, or 1 on chatbot and
taxonomy for `third-party-data-eu`.

| App | Image as generated stops at | Then stops at | Builds after | At runtime |
| --- | --- | --- | --- | --- |
| saas-starter | Install: latest pnpm refuses unapproved build scripts | `POSTGRES_URL` missing; then `/pricing` calls Stripe while prerendering | 3 changes | Pages answer 200 |
| chatbot | Install: `pnpm-workspace.yaml` not copied | – | 1 change | **500**: `relation "User" does not exist` |
| Next-js-Boilerplate | Install: `package-lock.json` out of date, chosen over `bun.lock` | Bun 1.2 cannot read the lockfile; then the build runs migrations | 3 changes | `/` 200, `/counter` **500** |
| spliit | Install: `postinstall` runs Prisma without its schema | The same `postinstall` runs `migrate deploy`, without a URL; then server variables are missing | 2 changes | Pages answer 200 |
| Prisma demo | Install: `postinstall` runs Prisma without its schema | `/posts` reads the database while prerendering | Not reached: Accelerate refuses `postgres://` | – |
| umami | Install: pnpm version refused by `engines` | `DATABASE_URL` missing; its script then connects to the database (read, not run) | 3 changes | Pages answer 200 |
| saas-starter-kit | Build: `prisma db push`, `DATABASE_URL` missing | – | 2 changes | 200, and `SELECT 1` works |
| next-saas-stripe-starter | Install: latest pnpm refuses unapproved build scripts | The same, with `pnpm-workspace.yaml` copied | 2 changes | Pages answer 200 |
| rallly | Install: no lockfile in `apps/web`, `npm install` fails | Stopped here (#191) | – | – |
| taxonomy | Install: latest pnpm refuses the lockfile version | `next.config` validates server variables | Stopped here (#187) | – |

In every app that ran, the database had no table. "Pages answer 200" says that
the server starts, not that the app is usable.

## Findings

### Package manager version (#193, new)

First blocker in six apps. `corepack enable` takes the latest pnpm when
`package.json` has no `packageManager`, Bun is fixed to 1.2, and
`pnpm-workspace.yaml` is not copied before the install. Adding `packageManager`
to `package.json` is not a fix: pnpm 12 then finds its lockfile out of date
(umami). The version has to be set in the Dockerfile.

### Migrations (#183, #185)

- Six apps run migrations from their build or install scripts: chatbot,
  Next-js-Boilerplate, spliit, umami, saas-starter-kit (`db push`), and rallly
  through `buildCommand` in `vercel.json`.
- The image build has no database, so they fail, or worse: chatbot prints
  "POSTGRES_URL not defined, skipping migrations", builds, starts, and answers
  500. `deploy --wait` would report a success: `/` answers 307.
- The finished image has no migration tool and no migration file. The user
  cannot run them from the container either.
- The three apps that publish a Dockerfile for self-hosting (spliit, umami,
  rallly) all do the same thing: they put the tool and the migrations in the
  image, and run `prisma migrate deploy` **when the container starts**, before
  the server.
- `MIGRATION.md` never mentions migrations.

### Variables needed by the build (#183, #185)

Three different needs, which ADR-0013 has to tell apart:

| Need | Seen in | Is a dummy value enough? |
| --- | --- | --- |
| The variable must exist: a check at import, or in `next.config` | saas-starter, spliit, umami, taxonomy | Yes. spliit and umami do it in their own Dockerfile |
| A page calls a service while prerendering | saas-starter (`/pricing`, Stripe) | No: it needs the real secret, or a dynamic page |
| A page reads the database while prerendering | Prisma demo (`/posts`) | No: it needs a database the build can reach, or a dynamic page |

### Prisma (#184)

Confirmed on spliit and the Prisma demo. taxonomy has the same `postinstall`,
hidden behind its pnpm failure. spliit adds a case: its `postinstall` also runs
`migrate deploy`, so copying the schema is not enough. Its own Dockerfile
installs with `--ignore-scripts`, then runs `prisma generate` as a separate step;
that worked here.

The image has no `openssl`. Prisma 4 warns about it (taxonomy, not run). Prisma
6 still picks the right engine and queries the database (saas-starter-kit).

### Variables that `deploy` asks for (#194, new)

Every name read in the repository is `required`, tests and tooling included.
`deploy` stops for 90 names on umami and 115 on rallly. An optional variable left
without a value reaches the container as an empty string: Next-js-Boilerplate
fails on `ARCJET_KEY: Invalid input`, and does not when the variable is absent.

### Connection names (#195, new)

`deploy` does not set `DATABASE_URL_UNPOOLED` (next-saas-stripe-starter) or
`DIRECT_DATABASE_URL` (umami), and asks the user for them. The Prisma demo uses
Accelerate, which refuses the URL that `deploy` sets.

### Other issues of the milestone

| Issue | Result |
| --- | --- |
| #187 MySQL detected as Postgres | Confirmed on taxonomy |
| #188 SaaS catalogue | Nine apps use services it does not know. Seven of them get `pass`, among them saas-starter-kit with Sentry, Mixpanel and Stripe |
| #189 `proxy.ts` | Missed in the three apps that have one: chatbot, Next-js-Boilerplate, rallly |
| #190 `vercel.ts` | Not seen in this sample |
| #191 Monorepos | Confirmed on rallly. The Dockerfile it publishes uses `turbo prune` |
| #186 Postgres version | Not tested: no data was copied |

### Smaller, without an issue

- `isrSignals` has false positives: the `revalidate` option of SWR in chatbot,
  and `public/sw.js` in spliit.
- `installCommand` and `buildCommand` in `vercel.json` are ignored without a
  warning (umami, rallly).
- Three apps ask for Node.js 24 (Next-js-Boilerplate, spliit, rallly). The two
  that were built start on the Node.js 22 of the image. #193 covers it.

## Order for 0.6

1. **#193**, then **#184**: without them, eight of the ten apps do not get past
   the install.
2. **#183**, then **#185**: without them, an app can deploy and not work.
3. **#194** and **#195**: they block the first `deploy`.
4. **#187**, **#188**, **#189**: small and independent, at any time.
5. **#186**, **#190**, **#191**: no result here moves them up. #191 is still the
   first to go to 0.7.

## Not covered

- A deployment on Coolify or Dokploy, and a data copy.
- Yarn: no app of the sample uses it. Bun was tried on one app only.
- The Next.js cache and image optimisation at runtime.
- Whether a finished app works once its migrations have run.
