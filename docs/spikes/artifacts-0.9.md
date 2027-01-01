# Restricted build downloads in 0.9

For the CLI option, see the [cold builds with `--artifact-proxy`](repair-downloads-0.9.md).
The original `--artifacts` experiment below remains the manual control.

The [recorded pair](artifacts-0.9.json) reproduces the
[0.8 SWC failure](public-apps-0.8.md) on the
[Prisma Postgres demo](https://github.com/prisma/nextjs-prisma-postgres-demo/tree/46c82a2d42053ca6d65608263bd3f9b6a06b9f3b)
for [#269](https://github.com/Pretorya/Epsylon/issues/269).
Both builds used the same pin, lock, Next.js 15.1.5, Prisma 6.3.0 and
standalone configuration. The configured copy renders `/` and `/posts`
on demand to isolate compiler downloads from database access.

| Build step | Observed SWC request | Image build exit | Doctor |
| --- | --- | ---: | --- |
| `npm run build` | Yes | 1 | `swc`, `build`, `network` |
| `NODE_USE_ENV_PROXY=1 npm run build` | Yes | 0 | No artifact failure |

The lock lists optional SWC dependencies but lacks the Linux x64 musl
package entry. The installed Next.js tried to download SWC during the
build. The restricted run reported a fetch failure and connection timeout.
A preliminary run also encountered DNS failure. Both classify as network
failures. The second build fetched the platform packages and completed.
This experiment measures the build only. The demo still needs
[Prisma Accelerate and reviewed migration history](prisma-accelerate-0.8.md)
to enter the PostgreSQL benchmark.

## Reproduce

Use a disposable Linux x64 Docker host with Buildx, Bash, Node 24, pnpm,
curl and GNU tar. Public package scripts run inside the isolated builder.
Use no private registry, host credentials or production access. The run
used Docker 29.4.2, Buildx 0.33.0 and Node 24 for the CLI. The generated
demo image used `node:22-alpine` and the engine control used `node:24-alpine`.
Remote tags can change.

```sh
pnpm install --frozen-lockfile
pnpm build
tmp=$(mktemp -d)
bash scripts/benchmark/run.sh --allow-public-builds "$tmp/downloads" --artifacts
cat "$tmp/downloads/artifacts.json"
pnpm exec vitest run test/artifact-log.test.ts test/doctor.test.ts
```

The builder uses an internal Docker network. `HTTP_PROXY` and `HTTPS_PROXY`
point to the [benchmark CONNECT allowlist](../../scripts/benchmark/proxy.mjs)
for both passes. Dependency installation can use that proxy. Only the
second build command opts Node fetch into the same proxy. No proxy
credentials, extra root certificates, disabled TLS or checksum overrides
were used. The existing base-image mirror is explicit in the runner.
The two builds may reuse install layers. No SWC cache is mounted.

A missing request, different failure class or failed control makes the
experiment fail. The runner invokes `doctor --build-log` on each private
log. Publish only `artifacts.json`. Delete the private directory after review.
The [deployment guide](../deploy.md#restricted-swc-and-prisma-downloads)
covers approved caches and platform checks.

## Prisma engine control

The same command builds the [local Prisma fixture](../../test/fixtures/next-prisma)
with Prisma 6.12.0. Its npm install uses `--ignore-scripts` so a postinstall
cannot populate the engine cache. With `RUN --network=none`, generation
failed with `ENETUNREACH`. Doctor identified `prisma-engine`, `generate`
and `network`. On the allowlisted network, generation succeeded and the
test checked that the generated native query engine was nonempty.
No database, Prisma account or schema mutation was involved.

The [separate compatibility test](../../test/doctor.test.ts) pairs an
OpenSSL 1.1 target with a Bookworm OpenSSL 3 image and a local loader log.
The static check makes `doctor` exit 1 even when no download is attempted.
