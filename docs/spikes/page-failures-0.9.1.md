# Page and service failures

For #298 we ran the [pinned applications](../../scripts/benchmark/apps.json)
with the isolated benchmark launcher at `dd33977`. We inspected the private
logs locally with the updated `doctor --build-log` against each pin.
The [redacted fixtures](../../test/artifact-log.test.ts) exercise both
output formats. The [0.9.0 results](public-apps-0.9.md) remain unchanged.

| Application and control | Phase | Observation | Next check |
| --- | --- | --- | --- |
| SaaS Starter, archived automatic log from #296 | Page collection, /api/user | POSTGRES_URL missing | Review module initialization and private build input approval |
| SaaS Starter, assisted replay | Prerender, /pricing | StripeConnectionError and DNS failure after approved synthetic inputs | Inspect the pricing read and its cache policy before choosing request-time access |
| Prisma Demo, assisted replay | Build | SWC fetch failed on the restricted network | Check optional platform dependencies and approved dependency access |
| Prisma Demo, configured offline GET / | Runtime, HTTP 500 | Prisma initialization failed without DATABASE_URL | Check runtime secret delivery |
| Same control with a synthetic loopback PostgreSQL URL | Runtime, HTTP 500 | InvalidDatasourceError and P6001, client requires the Prisma protocol | Review the Accelerate extension and generated client before considering direct database access |

A missing Stripe key is covered separately by a synthetic fixture. The
pricing replay showed a connection failure. It cannot establish credential
validity. The demo installs with `prisma generate --no-engine` and extends
the client with `withAccelerate()` in `lib/prisma.ts`. A successful SWC
download leaves these runtime requirements intact. The logs do not establish
a runtime route, so the table records the probe path separately.

## Reproduction

Build the CLI and use fresh output directories on an isolated Docker host.

```sh
pnpm build
out=$(mktemp -d)
bash scripts/benchmark/run.sh --allow-public-builds "$out/saas" --assisted nextjs/saas-starter
bash scripts/benchmark/run.sh --allow-public-builds "$out/demo" --assisted prisma/nextjs-prisma-postgres-demo
node dist/cli.js doctor --cwd "$saas_checkout" --build-log "$out/saas/6e33e58b1e55-assisted.log" --json
node dist/cli.js doctor --cwd "$demo_checkout" --build-log "$out/demo/46c82a2d4205-assisted.log" --json
```

Set the checkout variables to the corresponding extracted source directories.
For the runtime controls we used a temporary copy of the benchmark harness
restricted to the demo's configured pass. We explicitly used its existing
dependency proxy and request-time rendering settings. Capture the server
log privately before container removal and repeat with a synthetic direct
URL at startup only. Keep the runner on `--network=none` for both probes.
Neither Stripe nor Accelerate was reachable. No provider credentials were
used. Rendering changes remain deferred to 0.10.0.
