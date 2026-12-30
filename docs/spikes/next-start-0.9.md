# Can we run an ordinary Next.js build with `next start`?

**Decision for #266 · No-go for shipping this runner in 0.9.** Both samples
can serve requests without enabling standalone output. The first
production-only images were 3.3 to 4.6 times the size of their standalone
controls. Copying the whole build directory retained a synthetic build
secret on Stripe. Keep the existing standalone runner and reviewed
configuration edit.

These are isolated experiments. They are excluded from the
[public application benchmark](./public-apps-0.8.md). No CLI flag, runtime
fallback or change to the default image was shipped.

## Source and controls

- [Stripe starter](https://github.com/mickasmt/next-saas-stripe-starter/tree/c6df229ae73c207e87356d5e592779c511a9b56d),
  Next.js 16.3.4, pnpm 10. Leave the Fumadocs configuration and sources intact
  for `next start`. Use synthetic public URLs as in the 0.8 comparison.
- [pnpm workspace](https://github.com/Pretorya/Epsylon/tree/bfa4c4beac17e19284d5a3f1d62a7c6315f84811/test/e2e/pnpm-turbo),
  Next.js 16.5.0, pnpm 10.33.0. In a disposable copy remove only the
  `output` line to model a normal build. Keep workspace tracing, transpilation,
  packages and the application unchanged for both prototypes.
- For each pin, run `init` and `plan` from the app directory. Keep the
  generated Node 22 Alpine base, install, client generation, build commands
  and any separate migration stage. With default Next.js output, both
  original Dockerfiles reached the runner and failed to copy the missing
  `.next/standalone` directory. For the working standalone controls apply
  the reviewed `epsylon fix` edit on the same pins and rebuild.
- Use a disposable BuildKit builder on the internal network and the
  [benchmark proxy](../../scripts/benchmark/proxy.mjs) for public dependencies.
  Start containers with all capabilities dropped, no new privileges, 1 GiB
  memory, 256 PIDs and no published ports. Stripe had networking disabled.
  The workspace shared a private network with a fresh Postgres 16 container.
  Remove the builder, images, containers, network and disposable files.

## Runner experiment

Use the generated builder in both alternatives. Run the local executable
directly in the app directory as UID 1001 with `NODE_ENV=production`,
port 3000 and telemetry disabled. Avoid executing an arbitrary `start`
script. Replace the runner stage for the single app with the following
two stages. This includes the cache exclusion tested separately below.

```dockerfile
FROM base AS prod
RUN npm install -g pnpm@10
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile --ignore-scripts

FROM base AS runner
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
RUN addgroup --system --gid 1001 nodejs && adduser --system --uid 1001 nextjs
# Keep the cache out of the first layer that copies the build.
COPY --from=prod /app/node_modules ./node_modules
COPY --from=builder /app/package.json /app/next.config.* ./
COPY --from=builder /app/public ./public
COPY --from=builder --exclude=cache --chown=nextjs:nodejs /app/.next ./.next
USER nextjs
EXPOSE 3000
CMD ["node", "node_modules/next/dist/bin/next", "start", "-H", "0.0.0.0"]
```

For the workspace, repeat the generated workspace source copy and pinned
pnpm installation in `prod`. Copy the root store, `apps/web/node_modules`
and `packages` from that stage, preserving paths and symlinks. Include
`packages/shared/dist` and `packages/database/generated` from the builder.
Use `WORKDIR /app/apps/web` for the config, package, public and `.next`
copies and the command. The full-dependency variant in both layouts uses
the builder's dependencies directly and skips the second install.

## Measurements

Docker Engine 29.4.2 on Linux. Sizes are decimal MB from
`docker image inspect` (`.Size`). Startup is one wall-clock sample from
`docker run` to the first response at `/`, including container setup and
the in-container probe. It is not a latency benchmark.

| App | Runner | MB | First HTTP (s) | `/` | `/api/health` | Public / JS |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| Stripe | Standalone after edit | 87.1 | 1.26 | 200 | 404 | 200 / 200 |
| Stripe | `next start` production | 397.7 | 3.39 | 200 | 404 | 200 / 200 |
| Stripe | `next start` full | 421.7 | 4.22 | 200 | 404 | 200 / 200 |
| Workspace | Standalone after edit | 74.7 | 1.51 | 404 | 200 | 200 / 200 |
| Workspace | `next start` production | 248.0 | 2.27 | 404 | 200 | 200 / 200 |
| Workspace | `next start` full | 287.4 | 2.07 | 404 | 200 | 200 / 200 |

Stripe has no health route. The home page and `/_static/blog/cover-database.webp`
worked without a payment, auth or database test. The workspace has no home
page. Its health handler returned `ok` after a Prisma query against Postgres
and loading the shared build. We also fetched `/workspace.txt` and an actual
`/_next/static/` JavaScript file from each build. The workspace standalone
server lives in `apps/web`, so resolve its files from there.

The production Stripe runner resolved Fumadocs without TypeScript or
Drizzle Kit. The full variant included both development tools. Both
`next start` layouts encoded a one-pixel PNG with the native `sharp`
module on Alpine. These results cover the tested locks and platform only.
Other apps can depend on config imports in devDependencies, install scripts,
different native binaries or additional workspace build products.

## Safety and future selection

For each layout mount a fresh synthetic marker as a required BuildKit
secret in the build step only. Check it is nonempty in the step, then
look for the exact bytes in `docker history --no-trunc`, the runtime
environment and regular files streamed from `docker export`. Record only
paths and counts. Use a fresh builder for each replay because changing
a secret alone does not invalidate a cached step.

```dockerfile
RUN --mount=type=secret,id=SPIKE_MARKER,env=SPIKE_MARKER,required=true \
    test -n "$SPIKE_MARKER" && pnpm run build
```

The marker was absent from image history and the runtime environment.
The production Stripe image with the cache retained it in **two Turbopack cache
files** under `.next/cache/turbopack/v16.3.4-299180d3/`. A history-only
check would have missed the problem.

We found no marker in either standalone control or in the unfiltered
production workspace image. Rebuilding the Stripe production runner with
`COPY --exclude=cache` on the `.next` directory reduced the image to
257.8 MB and dropped the match count to zero. First HTTP took 3.28 s.
The home page, public asset, static JS and native PNG probe still passed.
The health path still returned 404.

The filtered workspace runner measured 231.8 MB and took 4.60 s to the
first HTTP response at `/` (404). Health, public asset and static JS still
returned 200. Native PNG encoding passed and the marker scan found zero
matches.

Even after this change, Stripe needs almost three times the standalone
image size. The workspace prototype also requires hand-selecting the
generated client, package links and shared build outputs. We have no
generic way to validate these copies or reconstruct a safe production
install for arbitrary user scripts.

An export check only covers the merged filesystem and an exact byte
sequence. It cannot rule out transformed data, logs, intermediate layers
or a build script embedding a secret in a page. Discard the isolated
builder after the probe. Never copy a cache into a runner layer and then
delete it in another layer.

An explicit future choice such as `stack.runner: next-start` would require a
schema change, lockfile and platform checks, a reviewed runtime file list,
and a health route for the selected application. Omission must preserve
standalone. Refuse an explicit export, a conflicting output mode or an
indeterminate configuration. Never retry a failed build in a different mode.
Keep the same migration guard, separate job and web rollout gate. Missing
build inputs, unresolved hooks and failed migrations must still stop their
respective steps. A successful response here does not validate deployment
on either hosting provider.
