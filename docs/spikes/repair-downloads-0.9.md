# Follow-up to the 0.9 public app benchmark

These are targeted replays for #286 and #288. The [#275 scorecard](public-apps-0.9.md)
and original JSON retain their original modes and results.

## ixartz and npm

At [bdb82ed](https://github.com/ixartz/Next-js-Boilerplate/tree/bdb82ed7a8527830f67c11cd9964d57386f30d97)
Next.js 16.5.0 was requested and 16.4.6 was locked. Running
`fix --lockfile` on the original checkout returned `manual` for the
competing Bun and npm locks. No file was deleted. After selecting npm
for the experiment, we copied only `package.json` and `package-lock.json`
into a new directory outside the checkout. This selection is manual.

Use a disposable local Docker host and build the CLI with `pnpm build`.
Set `app` to the pinned checkout and use a preloaded trusted Node image.
This run used Node 24.24.0 with npm 11.21.3.

```sh
export EPSYLON_NPM_IMAGE=mirror.gcr.io/library/node@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
docker pull "$EPSYLON_NPM_IMAGE"
node dist/cli.js fix --lockfile --cwd "$app"
pair=$(mktemp -d)
cp "$app/package.json" "$app/package-lock.json" "$pair/"
repair() { node dist/cli.js fix --lockfile --cwd "$pair" "$@"; }
repair
repair --resolve --allow-network
# Review the diff before replacing PREVIEW_ID with the returned ID.
repair --apply PREVIEW_ID --allow-network
repair
cmp "$app/package.json" "$pair/package.json"
sha256sum "$pair/package-lock.json"
```

The preview showed 52 changed entries, including the root, Next.js,
SWC targets and optional Sharp packages. Three independent CLI replays
produced identical diffs. Each approval reproduced the candidate and
passed a clean `npm ci --ignore-scripts` before replacement. The manifest
was identical and a second inspection returned `unchanged`. The lock
changed from SHA-256 `3c17468e58d6c08e5f660e2e1856b4ac299fcc72b5c1d5b163500ffbc44eaeba`
to `90f5e2857d65f70af5beff5ce4df90f3e32050d14ff46282f5954f682fb1d90e`.
It matched the [manual control](postgres-0.9.md) byte for byte. The CLI
resolved from the original lock without importing that control. Registry
changes may produce a different candidate later. This checks installation
only. Migration hooks and runtime configuration remain separate reviews.

## SWC and Prisma downloads

Run on a disposable Linux Docker host without production access. This
executes public application scripts. Use a private, fresh output directory,
inspect `cli-downloads.json` and remove the private logs after review.

```sh
pnpm build
tmp=$(mktemp -d)
bash scripts/benchmark/run.sh --allow-public-builds "$tmp/downloads" --artifact-builds
```

The [runner](../../scripts/benchmark/cli-downloads.mjs) uses the compiled
`init`, `plan` and `build` commands. A Docker wrapper selects the internal
BuildKit builder and the explicit `mirror.gcr.io` base image mirror.
Restricted controls pass credential-free Docker proxy variables for
package installation. Approved builds use `--artifact-proxy` with
`EPSYLON_ARTIFACT_PROXY` pointing at the [allowlisted proxy](../../scripts/benchmark/proxy.mjs).
All five builds disable layer reuse and have no mounted download caches.

| Sample | Network | Observed result |
| --- | --- | --- |
| [Prisma demo at 46c82a2](https://github.com/prisma/nextjs-prisma-postgres-demo/tree/46c82a2d42053ca6d65608263bd3f9b6a06b9f3b) | Restricted Node fetch | `BUILD_FAILED` with `swc / build / network` |
| Same demo | Approved | Downloaded both Linux x64 SWC variants and built the runner |
| Same demo | Unreachable proxy | `BUILD_FAILED` with proxy guidance at Alpine package setup |
| [Prisma 6.12 fixture](../../test/fixtures/next-prisma) | Engine tunnels denied | `BUILD_FAILED` with `prisma-engine / generate / network` on the schema engine checksum |
| Same fixture | Approved | Observed engine connections, successful generation and runner build |

The demo still has the manual standalone setting and request-time rendering
for `/` and `/posts` to avoid live reads during compilation. It still needs
Prisma Accelerate at runtime. Neither a database connection nor serving
those pages was tested. The runner compared checkout snapshots including
both npm inputs and checked the planned Dockerfile after every build.
Next.js 15.1.5 reported patching its own temporary lock copy inside the
builder. The checkout lock stayed byte-identical. No application scripts
or generated recipes were hand-edited. The CLI output, approved build logs,
runner environment and image history contained no proxy address. Cleanup succeeded.

The offline [build regression](../../test/build.test.ts) replays the
Taxonomy `libssl.so.1.1` loader error. It returns `native-library` after
one attempt. Proxy access cannot change that runtime library requirement.
