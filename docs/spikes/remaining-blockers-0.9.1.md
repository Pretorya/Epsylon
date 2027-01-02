# Remaining installation and migration blockers

For #299 we extracted fresh archives at the [benchmark pins](../../scripts/benchmark/apps.json).
Each application ran through `init`, `fix --migrations --json` and `plan`.
All four initial plans refused the database changes. Only ixartz and Spliit
offered a preview. After reviewing each diff we applied its ID to the same
temporary directory, repeated the preview and regenerated the plan.

## ixartz

The Drizzle split retained the named local scripts and the journal with one
SQL migration. The second preview reported an unchanged hook. The generated
image still uses `npm ci`. Next.js 16.5.0 is requested and 16.4.6 is locked.
The [assisted replay](assisted-0.9.1.md) failed at the frozen install.

`fix --lockfile` refused a repair in the presence of both bun.lock and
package-lock.json. After manually selecting npm, we copied the public
manifest and npm lock to an empty directory. This is **configured work**.
The offline check there reported eligibility. Resolution without
`--allow-network` returned `FIX_NETWORK_REQUIRED`. No lockfile was changed.
See the [reviewed repair](repair-downloads-0.9.md) for the separate
resolution, diff approval and frozen verification steps.

## Manual migration reviews

- Umami runs a database check after generation. SKIP_DB_CHECK allows a
  successful early exit. SKIP_DB_MIGRATION separately controls deployment,
  which prefers DIRECT_DATABASE_URL over DATABASE_URL. Establish how
  environment validation, connection checks, PostgreSQL version checks
  and failure exits will be preserved in order. A successful skip cannot
  establish that migration completed.
- BoxyHQ runs `prisma db push` between generation and the Next.js build.
  A direct schema write cannot substitute for reviewed SQL history.
  Review the history and a dedicated deployment job before changing the hook.

Both returned `manual` without a diff or approval ID and retained the
original package file. Complex migration rewrites and image adaptation
remain outside this change for 0.10.0.

## Supported control

Spliit retained its 28 SQL migrations. The approved split moved Prisma
generation into the build and left deployment to the Prisma job. A fresh
plan passed and the second preview proposed no further edit. This exercise
verified plan generation only. It adds no image or database successes to
the [published matrix](public-apps-0.9.md).
