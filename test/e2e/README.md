# End-to-end apps

Real, buildable apps for `pnpm test:compose` (`scripts/e2e-compose.sh`). Unlike
`test/fixtures/`, their lockfiles install and `next build` runs.

| App | What the test checks |
| --- | --- |
| `next-postgres-app` | `init` + `plan`, then the generated Compose stack builds and starts; `/api/health` answers `ok` only when the app reaches the Compose Postgres service; the prerendered home page shows `NEXT_PUBLIC_E2E_BUILD`, which only a build argument can put there |

`tsconfig.json` and Biome ignore this directory. Plain JavaScript keeps the app
free of TypeScript dependencies.
