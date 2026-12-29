# Prisma Postgres demo and direct PostgreSQL

**Decision for [#241](https://github.com/Pretorya/Epsylon/issues/241)**

The [pinned application](https://github.com/prisma/nextjs-prisma-postgres-demo/tree/46c82a2d42053ca6d65608263bd3f9b6a06b9f3b)
requires an application migration to use Epsylon's direct PostgreSQL URL.
Keep this a manual choice. The application owner must decide how to replace
Accelerate caching and review any database access from Edge middleware.
Epsylon can detect Accelerate, explain the change and run a reviewed
migration job. It leaves the source, dependencies and schema untouched.

## What the pin requires

- [The schema](https://github.com/prisma/nextjs-prisma-postgres-demo/blob/46c82a2d4205/prisma/schema.prisma)
  uses `postgresql` and `env("DATABASE_URL")`. The provider alone does
  not tell you which protocols the generated client accepts.
- [Postinstall](https://github.com/prisma/nextjs-prisma-postgres-demo/blob/46c82a2d4205/package.json)
  runs `prisma generate --no-engine`. [The client](https://github.com/prisma/nextjs-prisma-postgres-demo/blob/46c82a2d4205/lib/prisma.ts)
  imports `@prisma/client/edge` and applies `withAccelerate()`. This Prisma
  6.3.0 runtime expects a service URL (`prisma://` or `prisma+postgres://`)
  with an API key. A direct `postgresql://` connection fails validation.
  The original path needs a Prisma service account and a provisioned
  endpoint. See [Prisma's Accelerate guide](https://www.prisma.io/docs/accelerate/getting-started).
  The generation commands below are specific to version 6.3.0.
- [Home](https://github.com/prisma/nextjs-prisma-postgres-demo/blob/46c82a2d4205/app/page.tsx)
  and [posts](https://github.com/prisma/nextjs-prisma-postgres-demo/blob/46c82a2d4205/app/posts/page.tsx)
  pass `cacheStrategy` with 60-second TTL and stale-while-revalidate
  values. [Auth.js](https://github.com/prisma/nextjs-prisma-postgres-demo/blob/46c82a2d4205/auth.ts)
  shares the client through `PrismaAdapter`. Middleware re-exports `auth`.
- [The upstream instructions](https://github.com/prisma/nextjs-prisma-postgres-demo/blob/46c82a2d4205/README.md)
  create an initial migration in development and describe seeding.
  The pin contains `schema.prisma` and `seed.ts` but no SQL history.
  `prisma migrate deploy` cannot create these tables from the schema alone.
  Never substitute `db push` or run the upstream seed automatically.

## Evidence

| Experiment | Observation |
| --- | --- |
| [0.7 original and configured runs](public-apps-0.7.json) | Original build exited 1. Configured build exited 0 and `GET /` returned 500 with `PrismaClientInitializationError` offline. |
| Original Edge client, engine omitted, direct URL and prepared schema | `user.findMany` failed with `P6001` during datasource protocol validation. |
| Node client with engine, same URL and schema, original cache options | `PrismaClientValidationError` for unknown `cacheStrategy`. |
| Node client without those options | Created one synthetic author, one published post and one draft. The user read returned one row. The published post query returned one row with the matching author. An independent SQL join counted two posts, one published. |
| Edited app under `next dev`, unauthenticated | TypeScript passed. `GET /` returned 200 and contained the synthetic user. `GET /posts` returned 200, showed the published title and omitted the draft. |

The historical 500 and the direct URL diagnostic are separate observations.
The isolated experiment did not test a production build, authenticated Edge
requests, GitHub OAuth, a hosted Accelerate endpoint or migration of existing
data. Google Fonts downloads failed on the internal network and Next.js
used fallback fonts. No paid service or real user data was used.

## Reproduce the diagnosis

Run `epsylon init` followed by `epsylon plan` in a clean copy of the pin.
Look for `database.prismaAccelerate: true` and the missing
`database.migrations` entry in `epsylon.yaml`. Read the Prisma Accelerate
section in `.epsylon/MIGRATION.md`. A sanitized diagnostic for a direct URL
with the original client is `P6001 - invalid datasource protocol`.
Check the client import and generation flags before investigating SQL or DNS.

The [database profile](postgres-0.8.md) keeps the original revision skipped.
On a disposable Docker host after `pnpm build`, run

```sh
bash scripts/benchmark/run.sh --allow-public-builds /tmp/demo-pg --postgres prisma/nextjs-prisma-postgres-demo
```

The replay returned `verified: 0`, `blocked: "missing-migration-history"`
and `externalDependency: "Prisma Accelerate"`. The [original report](postgres-0.8.json)
remains unchanged. The manual experiment contributes no additional pass.

## Reproduce the manual variant

Use a separate temporary copy in a disposable Linux amd64 container. The
test used Node 24.24.0 Alpine, Next.js 15.1.5, Prisma and Client 6.3.0,
Accelerate extension 1.2.1 and PostgreSQL 18 Alpine.

1. Fetch dependencies through the [benchmark proxy](../../scripts/benchmark/proxy.mjs)
   before connecting the database. Use npm 10.9.2 with `npm ci --ignore-scripts`.
   npm 11.21.3 rejected missing optional esbuild entries in the lockfile.
   Supply the missing `@next/swc-linux-x64-musl@15.1.5` binary separately
   after verifying its registry integrity. Leave the upstream lockfile intact.
2. Run the local Prisma CLI commands below in the temporary copy. Review
   the diff before applying it to an **empty** temporary database. The test
   reviewed four tables (User, Account, Session, Post), two unique indexes
   and three foreign keys. These hashes cover the exact files including newlines.

   ```sh
   ./node_modules/.bin/prisma generate --no-engine
   ./node_modules/.bin/prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script > review.sql
   sha256sum prisma/schema.prisma review.sql
   ```

   | File | SHA-256 |
   | --- | --- |
   | `prisma/schema.prisma` | `7e6d9ea9eb4ba9bde910444ace22fef9a1d91118f4f845aa0d919b76b9cbf361` |
   | `review.sql` | `fc915138aa361855883d267c93db54f221c397bfb6b8a0b6454e905f6d00f252` |

3. Disconnect the dependency proxy. Put only the app and PostgreSQL on
   an internal Docker bridge with isolated gateway mode, no host mounts
   or published ports and tmpfs database storage. Use a disposable database
   owner without superuser rights. Apply the reviewed file through
   `psql -v ON_ERROR_STOP=1` inside the database container as that owner.
   Inject the owner's direct URL at runtime via `DATABASE_URL`. Run the
   home page query against the original client to reproduce `P6001`.
4. In `lib/prisma.ts` import `PrismaClient` from `@prisma/client`, drop
   the extension import and instantiate `new PrismaClient()` without
   `.$extends(withAccelerate())`. Use the engine generated by
   `./node_modules/.bin/prisma generate`. Retain the query options once to
   observe the validation error. Then remove both `cacheStrategy` blocks.
   The experiment left the unused dependency installed. For a permanent
   port, update postinstall, dependencies and lockfile, review caching
   semantics, and keep direct database access out of Edge execution.
5. Insert a synthetic user with two nested posts using `prisma.user.create`.
   Give them distinct titles and set `published: true` on only one. Repeat
   the page queries and compare with SQL. Run `tsc --noEmit` and `next dev`
   on loopback with a disposable `AUTH_SECRET`, `AUTH_TRUST_HOST=true` and
   `NEXT_IGNORE_INCORRECT_LOCKFILE=1` for this offline copy. Fetch both
   pages from inside the container. Delete the containers, private network,
   credentials and temporary copy after the run.

For a real deployment, author and review SQL migrations in development,
baseline any existing database deliberately and commit the reviewed history.
Re-run `epsylon init --update` and check the migration job in `epsylon plan`.
GitHub sign-in needs a separate OAuth application and callback configuration.
