# ADR-0014: One Next.js app per pnpm workspace manifest

| | |
| --- | --- |
| **Status** | Accepted |
| **Date** | 2026-12-25 |
| **Amends** | [ADR-0002](./0002-manifest-and-epsylon-yaml.md), [ADR-0004](./0004-manifest-v1-and-init.md), [ADR-0010](./0010-init-update-manifest-merge.md), [ADR-0012](./0012-dokploy-as-a-second-host.md) |
| **Issues** | #191, #208 |

## Context

A pnpm workspace can contain several Next.js applications. Each needs its own
deployment identity, environment and routes. They share a lockfile and can
depend on local packages through `workspace:*`.

## Decision

Use the Git repository root as the pnpm workspace root. At that root, when
the root package does not declare Next.js, `epsylon init` lists member apps
in path order and exits successfully without writing anything. This also
applies to a single match. JSON callers receive the paths in `data.apps`.
A member declares `next` in dependencies or devDependencies and matches
the inclusion and exclusion patterns under `packages` in `pnpm-workspace.yaml`.
Discovery reads package metadata without invoking pnpm, Turbo or project scripts.

Select one app with `epsylon init --cwd apps/web` or run from that directory.
Keep `epsylon.yaml` and `.epsylon/` in the app. Use the same directory for
subsequent commands. Environment, database, Vercel and package checks stay
local to the app. Read the package manager, lockfile, install files and Node
version from the workspace root, with the app's Node constraint taking priority.

`project.root` is the app path relative to the build context, with forward
slashes. A single-app repository keeps `.` and its existing generated files.
For a workspace member, `init --update` refreshes the path even in older
manifests, preserving the user's project name and host settings.

### Image and deployment

Install from the frozen workspace lockfile. Keep the workspace package links
and use [pnpm filtering](https://pnpm.io/filtering) to run build scripts for
the app and its dependencies in dependency order. A repository can use Turbo
at its root. The image does not require the root build script or build every app.
The wider context includes all workspace sources. Keep credentials outside
the repository and exclude local files with a root `.dockerignore`.
Changes to shared sources may invalidate the install layer.

For [shared Prisma clients](../spikes/migrations-workspaces-0.7.md),
`init` follows explicit `workspace:` dependencies from the selected app.
It records package directories in optional `stack.prismaGenerators` and
refreshes that list on `init --update`. The Prisma CLI must be declared
by the package or workspace root. Look for a client generator in
`prisma/schema.prisma` or `schema.prisma`. Skip generation covered by
recognised lifecycle hooks. After the frozen install, run the local
`prisma generate` from each remaining package before the builder and
migrator stages. Prisma resolves the package configuration, multi-file
schema and output directory. This step receives no build secrets and
never applies migrations.

Set `output: "standalone"` and point [Next.js outputFileTracingRoot](https://nextjs.org/docs/app/api-reference/config/next-config-js/output)
at the absolute workspace root. Copy the full standalone tree, place public
and static files under the app path and start `node apps/web/server.js`.
Run the migration command from the app directory.

For `apps/web`, both hosts build with `apps/web/.epsylon/Dockerfile` from
the clone root. Use the same paths for the optional migration stack.

| Host | Compose location | Resolution of build context |
| --- | --- | --- |
| Coolify | `/apps/web/.epsylon/docker-compose.yml` | `base_directory` stays `/`, so context is `.` |
| Dokploy | `apps/web/.epsylon/docker-compose.yml` | Compose starts in the file's directory, so context is `../../..` |

## Consequences

The Git source must include the root lockfile, workspace configuration,
shared packages and generated app files. One deployment still manages one
app. Nx task graphs, custom Turbo pipelines and other workspace managers
are outside this contract. The Compose suite runs a pnpm + Turborepo fixture
with both host layouts. Its HTTP route imports a built shared package and
queries Postgres.
