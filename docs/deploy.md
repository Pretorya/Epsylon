# Deploy a Next.js app to Coolify

English · [Français](deploy.fr.md)

This guide is the path from a Next.js repository to an HTTPS application on
Coolify. For Dokploy, see [deploy-dokploy.md](deploy-dokploy.md). It does not certify GDPR compliance. `check` reports technical gaps
only.

Install [Epsylon 0.9.0](release/0.9.0.md) with Node.js 24 or later.

```bash
npm install -g epsylon@0.9.0
epsylon --version
epsylon --help
```

From this repository, `pnpm install && pnpm build` then `node dist/cli.js`, or
`pnpm dev`, run the same commands.

For 0.5 through 0.8 projects, see the
[0.9 upgrade steps and compatibility matrix](release/upgrade-0.9.md).

The [0.9 rehearsal](dogfood/0.9-runbook.md) uses a Prisma route that
requires 42 rows at the expected revision. If a migration fails, check its
history and the deployment ID first. The previous application can still
return HTTP 200. Running a probe does not trigger a deployment.

## Local diagnostics

Use `epsylon doctor` before `init` or after changing dependencies. For either
host, the command works without credentials or a manifest. It reads an existing
`epsylon.yaml` to account for manual settings. It never writes to the project,
installs packages, starts project scripts or contacts the deployment provider.

```bash
epsylon doctor
epsylon doctor --cwd apps/web --json
```

At a pnpm workspace root, choose a listed app with `--cwd`. Doctor checks
the root lockfile and reads the selected app's build inputs and migration
risks. It reports the running Node.js version, looks up Git, Docker and the
package manager on PATH and tries `docker compose version --short`. It does
not start the daemon or run the package manager to verify its version.

The JSON envelope contains `data.checks`. Each entry has `id`, `operation`,
`status` and `message`. Read all entries, including repeated findings.

| Status | Example and next step |
| --- | --- |
| `pass` | The selected lockfile matches the checks available locally. |
| `warning` | Review a possible build secret or install Docker for local builds. Remote builds can proceed without local Docker. |
| `skipped` | Compose cannot be checked without Docker. For unverified lockfile metadata, follow the suggested check in a clean copy. |
| `error` | Select an app, repair a required lockfile or remove migrations from the build chain before proceeding. |

Any `error` sets exit code **1** and adds the blockers to `errors`. Otherwise
the exit code is **0**, even with warnings or skipped checks. A successful
diagnostic does not guarantee a successful build or deployment.

### Deployment readiness

Read `data.readiness.status` and `nextAction` first. The six `groups` cover
configuration, dependencies, environment, migrations, image build and
application health. Findings use `blocker`, `warning`, `pass`, `unknown` or
`stale`. Follow each `action` and use `checkIndex` to find the original entry
in `data.checks`, starting at zero. Findings specific to readiness include a
`message` instead. A blocker makes the report `blocked`. Any remaining warning,
unknown or stale evidence makes it `partial`. All groups must pass for `ready`.

After reviewing the plan and test inputs, save a result **outside the build
context**, including the workspace root. Use your own public health route.

```sh
result=$(mktemp)
epsylon build --smoke --probe-path /api/health --expect-status 200 --json > "$result"
epsylon doctor --build-result "$result" --json
```

Doctor only reads the result. A plain build leaves health unknown. Docker
availability and `--build-log` cannot confirm a successful build. A change to
the generated files or checkout metadata, including a sibling package, can
invalidate a result. Use a trusted local file. The metadata check cannot
detect changes in shell values or external files. Repeat the smoke test
after changing inputs. Older, malformed or unreadable results cannot confirm
success. See [the limits of this check](adr/0019-readiness.md).

The new assessment leaves the original diagnostic exit code unchanged.
For example, a failed smoke test can give `blocked` with doctor exit 0.
Read the report in CI and check the build command's own exit code.
Use `status --probe` for the deployed app. Use `epsylon check` separately
for technical compliance rules such as hosting region and backup settings.
Neither command certifies GDPR compliance.

### Next.js standalone output

The Dockerfile copies `.next/standalone`. The `next-config` check inspects
`next.config.js`, `.mjs`, `.ts` or `.mts` in the selected app without importing it.
In `doctor --json`, `data.nextConfig.file` and `findings` describe each
setting, its state, evidence and remedy. A compatible setting passes.
A missing or indeterminate setting raises a warning. A known incompatible
setting, including static export or a custom `distDir`, is an error. Decide whether the app should
run as a Node server before switching away from static export.

For a Node server, set `output: "standalone"`. For a pnpm member also resolve
`outputFileTracingRoot` to the absolute workspace root. In `apps/web`,
use `resolve(import.meta.dirname, "../..")` with `resolve` from `node:path`
in an ES module or `require("node:path").resolve(__dirname, "../..")` in
CommonJS. This keeps shared files in the image and places the server at
`.next/standalone/apps/web/server.js`. An environment variable or
`process.cwd()` alone cannot establish that root during static analysis.

Select the same app at each step. Omit
`--cwd apps/web` when running inside the app. Save your changes and stop
other writers before applying. Replace `PREVIEW_ID` with the ID from the
diff you reviewed.

```bash
epsylon doctor --cwd apps/web
epsylon fix --cwd apps/web
epsylon fix --cwd apps/web --apply PREVIEW_ID
epsylon fix --cwd apps/web --json
```

`fix` previews without writing. It shows the app, file, reason and a
unified diff. `[unchanged]` hides existing source on split lines. With
`--json` read `data.app`, `data.file`, `data.reason`, `data.action` and
`data.next`. Only `preview` and `applied` include `data.previewId` and
`data.diff`. A `manual` result needs review. `unchanged` means the standalone
settings already match. Neither result can be applied.

After a successful apply, preview again to check for `unchanged`. An old ID,
a different app or a changed proposal fails with exit 1. Check the local
diff and permissions, resolve any conflicting changes, then review a new
preview. No backup is saved. Run `doctor` for other findings and `init`
separately for the manifest.

On 0.8, use `epsylon init --fix-next` and `epsylon init --fix-next --apply PREVIEW_ID` instead. This flow remains available in 0.9. Its optional
`--dry-run` previews only. Use the ID from the same command.

The edit inserts missing options into one literal object or creates
`next.config.mjs`. The object can be inline or a `const` used only for the
export. In 0.9, the inspector also recognises these plugin inputs without
loading the plugins.

- `withBotId(config)` with a named import from `botid/next/config`.
- `createMDX()(config)` with a named import from `fumadocs-mdx/next`.
- `plugins.reduce((config, plugin) => plugin(config), base)` where `plugins`
  is a single-use constant array containing only `withBotId` or `createMDX()`.

Named import aliases work. In a wrapped object, a conditional spread is safe
only if both branches are object literals with keys limited to `basePath`,
`assetPrefix` and `redirects`. Other wrappers, ambiguous spreads, computed
keys, conflicting output modes, multiple files and links require manual review.
The diff preserves plugin order. Build the image and verify the server and
public assets because a plugin can still change its input at runtime.

To undo, remove only the added lines and import, or delete the newly created
file if it has no later edits. Count approved edits separately from untouched
builds in benchmarks.

### Restricted SWC and Prisma downloads

Keep the plain BuildKit output private and outside the build context.
From the directory where you saved it, run the following command.

```sh
epsylon doctor --cwd ./apps/web --build-log ./build.log --json
```

`--build-log` resolves relative to the shell directory. Doctor reads the
last 128 KiB of a regular file. It reports at most 12 findings in
`data.artifactDiagnostics`. Each includes the artifact (`swc` or
`prisma-engine`), stage (`install`, `generate`, `build`, `runtime` or
`unknown`), cause and fixed guidance. No log text, paths or credentials
are copied from the log. These warnings describe a previous run. A missing
or unreadable file is an error. An empty list means no failure signature
was recognised. Supply a private excerpt if the first error was truncated.

The same flag accepts a local Next.js server log. `data.pageDiagnostics`
lists up to 12 findings with a phase (`page-collection`, `prerender` or
`runtime`), cause, evidence and next action. Doctor includes the root route
or a static route it can match to the checkout. Ambiguous page failures
retain an unknown cause. Check missing inputs separately from failed service
requests. A successful SWC download leaves runtime database requirements
unchanged. Doctor never enables a proxy or contacts the service.
See the [isolated replays](spikes/page-failures-0.9.1.md).

| Cause | What to check |
| --- | --- |
| `network` | Check access from the failing stage. Verify DNS, certificate trust and the approved proxy or cache. A successful package install can precede a blocked Node fetch. |
| `package` | Check the pinned version, registry and optional dependencies. Review the [Next.js SWC lockfile guidance](https://nextjs.org/docs/messages/failed-loading-swc) and the target package, for example `@next/swc-linux-x64-musl` for Alpine x64. Commit a reviewed lockfile and replay the frozen install. |
| `platform` | Match architecture, OS and libc. Regenerate Prisma for the target. Avoid copying native dependencies across platforms. |
| `native-library` | Compare `data.prisma` with the loader error. A repeat download cannot supply a missing `libssl.so.1.1`. Align the base images, OpenSSL and Prisma targets as described below. |
| `unknown` | Review the first failure locally. A generic loader or checksum error alone cannot identify the cause. |

The [restricted demo replay](spikes/artifacts-0.9.md) uses an approved
proxy for packages and opts in to [Node proxy support](https://nodejs.org/api/cli.html#node_use_env_proxy1)
with `NODE_USE_ENV_PROXY=1` only for the second build step. Epsylon never
enables it automatically. For disconnected builds, populate a trusted cache
for each version, CPU and libc. A [Prisma engine mirror](https://www.prisma.io/docs/orm/reference/environment-variables-reference#prisma_engines_mirror)
must include the required binaries and checksums. Keep TLS and integrity
checks enabled. Supply credentials through [BuildKit secret mounts](https://docs.docker.com/build/building/secrets/)
for the specific command. Keep them out of Dockerfile arguments, permanent
environment variables, image layers, caches and logs.

### Approved artifact proxy

For a local build behind a trusted HTTP(S) proxy, first verify that the
builder can reach the proxy and pull the base images. Use BuildKit with
secret environment mounts and [Node proxy support](https://nodejs.org/api/cli.html#node_use_env_proxy1)
in the image (22.21+ on 22.x or 24+, excluding 23). For example, replace
the example origin with the one approved for your environment.

```sh
EPSYLON_ARTIFACT_PROXY=http://proxy.example.org:3128 epsylon build --artifact-proxy
```

The flag reads only the process environment. Credentials, paths, query
strings and proxy declarations in `environment.variables` are refused.
Review the root `.dockerignore` and remove any Dockerfile-specific ignore
file only after transferring its rules. Epsylon verifies the saved plan,
then streams the recipe over stdin with no layer reuse. Each dependency
setup, install, Prisma generation and application build step receives
the proxy via a BuildKit secret. Node steps set `NODE_USE_ENV_PROXY=1`.
Trust the scripts and the proxy before opting in. Scripts can read the
origin, and tools that ignore proxy variables can still connect directly.
Enforce egress restrictions at the network boundary.

The flag leaves scripts, generated files, base image pulls, runtime and
remote builds unchanged. Without it, normal Docker networking applies.
TLS and integrity checks stay enabled. Check `data.artifactDiagnostics`
on failure. A missing native library still requires an image or target
change. See the [isolated replay](spikes/repair-downloads-0.9.md).

### Prisma engines and Docker

`doctor --json` reports `data.prisma.images` and `data.prisma.findings` when
it finds Prisma. Check the package and schema paths, resolved versions,
generator and `binaryTargets`. Doctor reads npm and pnpm locks, including
built pnpm workspace dependencies, and falls back to exact package pins.
Missing versions, computed settings and unrecognised image names stay unknown.

The check follows the builder and runner in `.epsylon/Dockerfile` when
available. A fresh `plan` uses the manifest's Node version on Alpine in
both stages and overwrites local Dockerfile edits. Verify the CPU, installed
libraries and generated files in the actual images before deploying.

| Image family | Example native query engine for x86-64 |
| --- | --- |
| Alpine 3.17+ with musl and OpenSSL 3 | `linux-musl-openssl-3.0.x` |
| Debian Bookworm with glibc and OpenSSL 3 | `debian-openssl-3.0.x` |

See the [Prisma target matrix](https://www.prisma.io/docs/orm/v6/reference/prisma-schema-reference#binarytargets-options)
for other architectures. The Alpine OpenSSL 3 target requires Prisma CLI
4.8.0 or later on x86-64 and 4.10.0 or later on ARM64. An exclusive target for the wrong C library or a
known conflicting OpenSSL version is an error. `native` depends on the
generation environment. [Taxonomy](spikes/public-apps-0.8.md) hit a missing
`libssl.so.1.1` with Prisma 4.13. This is a risk on current Alpine because
[OpenSSL detection can fall back to 1.1](https://www.prisma.io/docs/orm/reference/system-requirements).
Upgrade the CLI and client together, refresh the lock and regenerate on the
target platform. Avoid adding obsolete libraries. With an engine-free client,
check the driver adapter and migration tooling separately. MySQL and SQLite
still require external management. Doctor changes no provider or package.

### When does the app need a variable?

Run `epsylon doctor --cwd apps/web --json` for a workspace app, or omit
`--cwd` at the app root. Read `data.environmentInputs` alongside the
existing `data.buildInputs`. Each entry describes one name.

- `phase` summarises the observed uses as `build-only`, `runtime-only`,
  `shared` or `unknown`. A shared module can load during both page
  collection and server startup. Check `evidence` for each path and reason.
  Computed keys such as `process.env[key]` appear by location only in
  `data.dynamicEnvironment`.
- `requirement` is `required`, `conditional`, `optional` or `unknown`.
  Check each guard, fallback and expected `shape`. For example, Rallly
  compares `NEXT_PUBLIC_SELF_HOSTED` with a boolean string. Its optional
  `NEXT_PUBLIC_COOKIE_DOMAIN` takes a bare registrable domain without
  protocol, port or path. `SECRET_PASSWORD` needs at least 32 characters.
  Doctor describes these constraints without testing your secret values.
- `settings` shows the manifest flags (detected defaults before `init`)
  or `null` for an undeclared name. `delivery` and `action` explain how
  to resolve differences. Keep `NEXT_PUBLIC_` build arguments safe for
  browsers. Rename a private variable marked `blocked`. For a runtime
  guard like Umami's `APP_SECRET`, supply a private value with
  `deploy --env-file`. Review conditional build checks separately.
  Only enable `build: true` for a trusted build that needs a private
  BuildKit secret. `init --update` preserves reviewed variable settings.

To check public formats in one file, run
`epsylon doctor --cwd apps/web --env-file ../public.env --json`.
The path is relative to the invoking directory. Doctor compares only the
file's inputs with recognised public cookie-domain and boolean-string schemas.
It does not merge shell values, print values, change switches or approve
private inputs. `data.publicBuildInputs` gives the selected root, variable
name, evidence locations and a status. `missing` includes empty assignments,
`invalid` indicates a format mismatch and `matches` covers syntax only.
Verify domain registrability separately. A comparison alone or conflicting
evidence calls for `manual` review. Check optional inputs before setting them.

The scan includes workspace dependencies with a build step. It never runs
application code. Review unknown callers and dynamic keys manually.

### Database access during a build

Read `data.databaseAccess` alongside `data.buildInputs` and
`data.migrationRisks`. Each entry gives a source location, phase, confidence,
evidence and next step. A confirmed guard identifies a requirement. Doctor
never runs it, reads secret values from your environment or tests connectivity.

| Phase | What to check |
| --- | --- |
| `collection` | Check imports. A client constructor or a validation guard may fail before rendering. Defer initialization if the module needs runtime inputs. |
| `validation` / `build-input` | Check the named variable and the guard or script that consumes it. A valid URL can still point to an unreachable server. |
| `build-query` / `prerender` | Inspect the indicated script, module import or route. Move live reads to request time, for example with [connection()](https://nextjs.org/docs/app/api-reference/functions/connection) before the query. If static generation needs rows, provide an isolated database reachable from the builder and opt into secrets only for trusted builds. |
| `runtime` | Verify the running app's connection. Keep credentials at runtime. |
| `uncertain` | Inspect wrappers, dynamic parameters and route caching. Static analysis recognises common direct calls and cannot follow arbitrary imports. |
| `migration` | Remove database mutations from install and build hooks. Review the migration command before deploying. `plan` still blocks risky hooks. |

A route can appear alongside a validation for the same URL. Neither a
possible query nor a runtime finding automatically enables build secrets.

Both `doctor` and the `fix` preview report `route`, `kind` and, for linked
helpers, `via` in `data.databaseAccess`. A conditional import leaves execution
uncertain. For example, the SaaS starter's `/pricing` calls Stripe
(`external-request`). Its imported Postgres client alone proves no query.
In the Prisma demo, compare the runtime query on `/` with the possible
prerender on `/posts`. Check each `source` and `confidence` before editing.

For live data in an App Router page, a reviewed change might look like this
with an existing Prisma client.

```tsx
import { connection } from "next/server"

export default async function Posts() {
  await connection()
  const rows = await prisma.post.findMany()
  return <p>{rows.length}</p>
}
```

A module-level read still runs before `connection()`. Defer it too. Review
`getServerSideProps` for the Pages Router. Request rendering can reduce
caching, needs a database available at runtime and precludes static export.
To keep static output, consider a reviewed snapshot or explicit inputs from
an isolated test database. Never connect production to an image build.
A build secret alone cannot provide connectivity.

The advice is manual. `fix --apply` leaves page logic and caching untouched.
Run `pnpm test:compose next-postgres-app` in the Epsylon repository to build
the fixture offline after dependency installation, check changing Postgres
rows at runtime and test the same offline image with and without a secret.

## Order

For a new app, review `doctor` warnings and `fix` proposals before
continuing. Approve edits separately. For an existing project, start
with `epsylon init --update --dry-run` and preserve your saved IDs.

```bash
epsylon doctor
epsylon fix
epsylon init
epsylon fix --build-inputs
epsylon fix --migrations
epsylon plan
epsylon check
# Optional with local Docker and test inputs
epsylon build --smoke
# Review, commit and push generated files before deploying.
epsylon deploy --dry-run
# Review the proposed changes on Coolify.
epsylon deploy --wait
```

| Command | Result |
| --- | --- |
| `init` | Writes `epsylon.yaml`. Refuses a repository that is not Next.js. `--update` refreshes an existing manifest from the repository and keeps `target`, `compliance`, the project name and your variables (`--dry-run` prints the changes only). `--force` replaces it from scratch, `applicationUuid` included. `--target dokploy` writes a manifest for [Dokploy](deploy-dokploy.md). |
| `plan` | Writes `.epsylon/Dockerfile`, `.epsylon/docker-compose.yml`, and `.epsylon/MIGRATION.md`, `.epsylon/docker-compose.local.yml` when Postgres was detected, plus `.epsylon/vercel-routing.mjs` when `vercel.json` has redirects, headers or rewrites (import it in `next.config`, see `MIGRATION.md`). Secret values are not written. |
| `check` | Evaluates the bundled rules and prints a report. `--report` also writes `.epsylon/COMPLIANCE.md`. |
| `deploy` | Creates or updates one Coolify application, and with Postgres one Coolify database, and saves their uuids. |
| `status` | Reads the saved application, its last deployment, its database and its backup. `--drift` lists what differs from the manifest. Changes nothing. |

Every command accepts `--json` (one JSON object on stdout, no human prose) and
`--cwd <path>`.

For Dokploy, `target.dokploy.serverId: null` selects local deployment on a
self-hosted instance that allows it. A quoted ID such as `"srv_eu_1"` selects
an existing active deployment server. Set it before
`deploy --dry-run` on Dokploy Cloud or a remote-only instance.
The app, database and migration worker must share one server and environment.
If placement differs, restore the original selection before retrying. See
[placement and recovery](deploy-dokploy.md#placement-and-recovery).
Dokploy [status](deploy-dokploy.md#status) compares live server IDs with the
manifest using `--drift`. Its `--probe` checks the live web server address
and keeps HTTPS on the public hostname. Check the ingress if DNS differs.

## Local image

After `epsylon plan`, use a local Docker Engine with BuildKit and support for
`COPY --exclude`. For a pnpm member, add `--cwd apps/web` to each command.
Epsylon checks the member against the workspace and builds from the workspace
root for either host. For a single app the context is the app directory.

```sh
epsylon build --env-file ../test.env
epsylon build --smoke --env-file ../test.env --probe-path /api/health --expect-status 200 --timeout 300 --json
```

- Review the repository, install and build scripts and `database.migrations`
  first. The build runs project code and may download dependencies. It never
  calls a hosting provider, pushes the image or changes project files. If the
  Docker files are missing or stale, review `epsylon.yaml` and rerun
  `epsylon plan`. After changing workspace or install settings, first run
  `epsylon init --update` and review the diff.
- Use test inputs only. The optional file is relative to the shell directory.
  Keep it outside the context or use a regular `.env*` file. The generated
  source copy excludes dotenv files. Use `.dockerignore` for any other local
  credentials and check explicit install files. Like deploy, a nonempty shell
  value wins and machine settings such as proxy variables require the file.
  Supply required non-secret `NEXT_PUBLIC_*` arguments and all `build: true`
  secrets. BuildKit mounts the latter only during the build script. The script
  itself can still embed values in artifacts. A plain build runs neither the
  app nor its migration job. It retains a unique local tag and prints the
  exact `docker image rm` command.
- `--smoke` also requires declared runtime inputs. Unset database variables
  including `DATABASE_URL`, `DIRECT_URL` and `PGHOST` and omit them from
  the file. External databases, Prisma Accelerate and Valkey are unsupported.
  With managed PostgreSQL the CLI creates an empty database of the planned
  major version on an internal network, with temporary credentials and
  memory-backed storage. Only the planned migration job runs before startup.
  A nonzero job exit stops the test. Without PostgreSQL the app runs with
  networking disabled. No ports are published.
- The probe performs up to 12 GETs inside the container on port 3000,
  starting at `/` and accepting 2xx or 3xx by default. Redirects are not
  followed. Choose a public path without a query and comma-separated codes
  from 200 to 599. The total timeout defaults to 900 seconds, including the
  build. A response verifies HTTP readiness only. Check data separately.
- `--json` reports `data.stage`, `image` (ID and tag), `elapsedMs`, `probe`,
  `remove` and `cleanupFailures`. Failures exit 1. Smoke removes the run's
  containers, network and test tags on success, failure, timeout or interruption.
  If removal fails, inspect the listed names and remove only those resources.
  Docker retains base images and cached layers. Inspect them with `docker system df`
  and review shared cache use before any `docker builder prune`.

### Experimental automatic build

After `epsylon init`, review `epsylon.yaml`, the Docker context and the
project scripts. Use a trusted project and a local Docker Engine with
BuildKit. To try standalone output once, run the following from the app
directory. Omit `--env-file` if the shell already supplies all required
test inputs. This example displays the JSON and exit code even on failure.

```sh
result=$(mktemp) || exit 1
status=0
epsylon build --auto --env-file ../test.env --json > "$result" || status=$?
cat "$result"
printf 'Exit code %s\n' "$status"
rm "$result"
```

For a pnpm member, add `--cwd apps/web` from the workspace root. Set
`--timeout` in seconds if needed. The CLI generates a fresh plan in a
temporary copy and runs the normal migration checks before attempting
the same static `output: "standalone"` edit that `epsylon fix` can propose. It can
create a missing config or leave compatible output unchanged. An empty
`data.auto.edits` alone cannot distinguish a compatible config from a refusal.

#### Reading the result

| [Pinned example](spikes/automatic-0.9.1.md) | What happened | What to check |
| --- | --- | --- |
| Stripe Starter (`mickasmt`) | With synthetic public inputs, Epsylon added `output: "standalone"` to the temporary `next.config.ts` inside the Fumadocs wrapper. Docker built the runner. | Check `data.auto.config.action` for `updated`. An absent required `NEXT_PUBLIC_GOOGLE_CLIENT_ID` causes `INPUT_MISSING` before Docker. |
| BoxyHQ | `PLAN_INVALID` stopped the build before any edit. The build script runs `prisma db push`. | Inspect `epsylon fix --migrations` and review SQL history. A schema push cannot become a migration job. |
| Rallly (`apps/web`) | `AUTO_CONFIG_UNSAFE` stopped the build before Docker. The workspace configuration needs more than a standalone insertion. | Inspect `epsylon fix`, the self-hosting setting and `outputFileTracingRoot` manually. |

Exit 0 keeps a local image. Check `data.image` for its ID and tag and use
the displayed `data.remove` command when finished. No app, database, HTTP
probe or migration job runs. Exit 1 covers refusals, build failures,
cancellation, source changes and incomplete cleanup. Start with `errors`,
`data.stage` and `data.auto.nextStep`. For a private build log obtained
separately, run `epsylon doctor --build-log ../build.log`. Keep that log
separate from the JSON result. Combining `--auto` with `--smoke`,
`--probe-path`, `--expect-status` or `--artifact-proxy` exits 1.

#### What the copy protects

- Epsylon copies the files on disk, including uncommitted changes, new
  files and pnpm siblings. Nested `.gitignore` rules can exclude tracked
  files too. Old plans, Git metadata, dependencies, caches, dotenv files
  and common credential paths are omitted. Unsafe links are refused.
  Check the [copy rules](spikes/auto-workspace.md) and `.dockerignore`.
- Filename filters cannot find secrets embedded in source. Use test inputs
  only. Keep the explicit dotenv file outside the workspace or use a regular
  `.env*` file. Nonempty shell values take precedence. Public arguments can
  reach browser bundles. Only previously authorized build secrets use
  BuildKit mounts. Project scripts can still embed or transmit values.
  The copy isolates edits. Docker can run code and download dependencies.
- On completion or cancellation Epsylon removes the temporary copy and
  compares the selected source with the initial snapshot. Check
  `data.auto.integrity` and `data.auto.cleanup` for `unchanged` and
  `complete`. Excluded files and edits reverted between scans escape this
  check. Concurrent edits are never rolled back. Inspect `data.cleanupFailures`
  and remove only verified leftovers. A forced stop can prevent cleanup
  entirely. Docker retains its shared cache and base images.

#### Keeping a change for deployment

A successful local image leaves the original configuration and saved plan
untouched. `data.contextStamp` is null. A future deployment builds from the
selected Git revision and cannot reuse this temporary edit. To keep it,
run `epsylon fix` in the original app, review the diff, then run
`epsylon fix --apply <preview-id>` with that preview's ID. Regenerate the
plan with `epsylon plan`, test it and commit the reviewed changes before
deploying. Lock repairs, private build access and migration splits each
require their own review.

#### Comparing the four benchmark modes

| Mode | Allowed changes on a fresh checkout after initialization |
| --- | --- |
| Untouched | No application fixes or manual settings. |
| Assisted | Only reviewed `fix` proposals applied by their IDs, with shared synthetic defaults. |
| Automatic | One real `build --auto` with temporary edits and no extra approvals. |
| Configured | Explicit application-specific settings or manual changes, including rendering changes. |

The [automatic pass](spikes/automatic-0.9.1.md) built 1/10 images. Stripe
Starter also appears in the [assisted pass](spikes/assisted-0.9.1.md)
at 3/10. Compare each mode independently. Adding the scores would count
the same application twice. The benchmark removes the retained tag after
inspection and measures HTTP and PostgreSQL separately. The
[0.9.0 results](spikes/public-apps-0.9.md) use the original approval set.

Automatic deployment integration, complex migration rewrites, image
adaptation and prerender corrections are deferred to 0.10.0.

## Preview a deployment

After `epsylon plan`, use the same credentials, Git settings, domain and
application inputs as for a real deployment.

```sh
epsylon deploy --dry-run --env-file .env.production
epsylon deploy --dry-run --env-file .env.production --json
```

Coolify authenticates reads with `COOLIFY_TOKEN`. Epsylon reads projects,
servers and, as applicable, the saved applications, environment, database,
S3 storage, backup schedules and scheduled tasks. Missing required inputs,
failed authentication or invalid resources stop the preview with exit 1.
`--cwd`, `--take-over-domain` and `--create-database` model the same choices
as a real deployment. Omit `--wait` and `--timeout`, which are incompatible
with `--dry-run`.

Example excerpts from the terminal and from `data.changes` in the version 1
JSON envelope (`data.dryRun` is `true`).

```text
Dry run — Coolify, server srv-1, environment production
  create application: shop and deploy
  create build: .epsylon/docker-compose.yml [NEXT_PUBLIC_SITE, BUILD_KEY, EPSYLON_BUILD_ID]
  create environment: Application variables [NEXT_PUBLIC_SITE, BUILD_KEY, EPSYLON_BUILD_ID]
  create domain: https://shop.example.com
```

```json
{"resource":"build","action":"create","detail":".epsylon/docker-compose.yml","variables":["NEXT_PUBLIC_SITE","BUILD_KEY","EPSYLON_BUILD_ID"]}
```

`create` and `update` describe intended writes. An existing app gets a new
build even when its domain is `unchanged`. `delete` covers stale managed
tasks and duplicate backup schedules. `unknown` marks checks such as domain
ownership and pending SQL migrations. Server selection applies to creates.
The preview writes no files, uploads no application values, runs no build
or migration and never probes the site. A successful preview cannot verify
write permissions, the remote Git checkout or changes made after the reads.

### Diagnose a failed deployment

Use `epsylon deploy --wait` to follow the web build. Migration failures
also stop a deploy without `--wait`. Epsylon checks the failed deployment's
available logs for specific errors and prints fixed guidance in the terminal
or `errors[].message` (`DEPLOY_FAILED`, exit 1). It never prints log lines.
For example, `ERR_PNPM_OUTDATED_LOCKFILE` calls for regenerating and committing
the lockfile with `package.json`. If Prisma Client did not initialize, check
the committed schema and run `prisma generate` before building.

For missing variables, compare the names in `epsylon.yaml` with the environment
file and check which ones the build needs. If evidence conflicts or is missing,
open **Deployments** on the Coolify application and find the reported ID.
Use the migrations application for a failed migration. Check its SQL and
database history before retrying.

## What Coolify builds

`deploy` does not upload the Compose file. It creates a Coolify application
with build pack `dockercompose`. Coolify clones the git repository (public, or
private with a deploy key: see below) and reads `/.epsylon/docker-compose.yml` from that clone. That file has the
application only: a detected Postgres runs as a standalone Coolify database
(see "Postgres" below), and `.epsylon/docker-compose.local.yml` adds it for a
local run.

Commit and push `.epsylon/` on the branch you name below before the first
`deploy`. Coolify cannot build a file that is only on your machine.

The generated app service uses `build.context: .` and
`dockerfile: .epsylon/Dockerfile`. Coolify resolves that context from the
repository root. A local build uses the same directory:

```bash
docker compose --project-directory . -f .epsylon/docker-compose.yml build
```

### Install and build commands

Before building, review the output of `epsylon init` and `epsylon plan`. If the
app's `vercel.json` sets `installCommand` or `buildCommand`, `.epsylon/MIGRATION.md`
lists the field and the command the image runs. Epsylon never executes or prints
the override. Compare it locally and move any required steps into the project.
For a pnpm workspace, check Vercel settings in the app and run the image commands
from the workspace root.

With `--json`, `data.vercelCommands` lists overrides when present. `data.toolchain`
gives the manager, version source, selected lockfile, other candidates and the
local `check` and `repair` commands. If several managers are possible, confirm
the root `packageManager` and remove obsolete lockfiles. Run `epsylon init --update`
after changing the selection.

In 0.9, `doctor` and the `fix` preview compare direct requests with resolved
versions offline. npm formats 2 and 3 use the root package. For pnpm format
9.0, Epsylon checks the root and selected app entries in `importers`.
`data.toolchain.manifests` lists each package path and result. A nested
lockfile in an app does not replace the workspace lockfile.

A missing required package or a version outside its range is `stale`. For
example, Next.js 16.4.6 cannot satisfy 16.5.0. A changed request alone gives
`metadata-mismatch`. `unchecked` carries a reason for unsupported formats,
missing importers or unknown resolutions such as local links. Malformed files
are `unreadable`. Transitive dependencies still need a real install.

Read `data.installWarnings` in the fix preview even when the Next.js action
is `unchanged`. `fix --apply` never edits dependencies or lockfiles. If a
refresh is necessary, run the suggested `repair` in a clean copy using the
selected manager at the install root. Review the diff, then verify with
`npm ci --ignore-scripts` or `pnpm install --frozen-lockfile --ignore-scripts`.
A manual refresh counts as manual configuration in the benchmark.

### Reviewed npm lockfile repair

For a standalone Next.js app, start offline. Confirm the selected root,
npm version source, `npm ci` and stale direct dependency. Preload a trusted
local Docker image `node:<selected-version>-alpine`. To select a matching
image by tag or digest, set `EPSYLON_NPM_IMAGE` for both online commands.
The image must provide the selected Node and npm versions and a `node`
user. If npm is unpinned, review the exact bundled version in `npmVersion`.
The CLI never pulls an image for this repair.

```sh
epsylon fix --lockfile
epsylon fix --lockfile --resolve --allow-network
# Review the entire diff, then substitute the returned ID.
epsylon fix --lockfile --apply PREVIEW_ID --allow-network
epsylon fix --lockfile
```

Only public `package-lock.json` v2/v3 with semver dependencies is supported.
Keep competing lockfiles intact and confirm the authoritative manager.
For a confirmed standalone npm app with multiple locks, review an isolated
copy of just the manifest and npm lock. Workspaces, shrinkwrap, pnpm, Yarn,
Bun, private sources, project `.npmrc`, patches and links need manual review.

Resolution runs `npm install --package-lock-only --ignore-scripts`
in a disposable container with registry access. Inspect the per-entry
diff, including optional and transitive changes. Stop here to reject it.
Application repeats resolution, checks the ID and runs a separate clean
`npm ci --ignore-scripts` before replacing only the lock. A stale ID or
failed verification leaves the original intact. Pause edits during approval.
Expect `verified: true` and then `unchanged`. Review lifecycle scripts
separately before a normal build. The generated recipe still runs `npm ci`.

### Versions of the image

The image installs with the package manager version of the project. `init` reads
it from `packageManager` in `package.json`, then from `engines`, then from the
pnpm lockfile. It uses Node.js 22, or a later version when `engines.node` asks for
one. To choose yourself, set the versions in `epsylon.yaml`, in quotes, and run
`epsylon plan` again:

```yaml
stack:
  packageManager: pnpm
  packageManagerVersion: "10" # or an exact version, such as "10.33.0"
  nodeVersion: "24"
  installFiles: # copied before the install
    - patches
    - pnpm-workspace.yaml
```

Add to `installFiles` any other file the install reads, such as a script called by
`postinstall`. `init --update` keeps your choices while the repository allows
them.

For a `prisma generate` postinstall, run `epsylon init --update` and then
`epsylon plan` on an existing project. Epsylon copies `prisma/schema.prisma`
or `schema.prisma` and the root Prisma config before installing dependencies.
Add any custom schema paths or modules imported by the config to
`stack.installFiles`. Move database changes out of install and build scripts
before running `plan`.

### Shared Prisma clients

In a pnpm workspace, run `init --update` from the selected app. Check
`stack.prismaGenerators` for shared packages that need client generation.
Epsylon follows direct and transitive `workspace:` links and runs the local
Prisma CLI in each detected package after installation. Keep the schema,
config and generator dependencies in Git. Generation must work without
database access or build secrets. For nonstandard schemas, define a package
hook that runs `prisma generate` with the appropriate options.

### Build arguments

Non-secret `NEXT_PUBLIC_*` variables in the manifest are passed as build
arguments, because Next.js inlines them during `next build`. Changing one
needs a new deployment, not only a restart.

### Server variables during the build

`init`, `init --update` and `plan` report build inputs with their source
and a suggested action. With `--json`, see `data.buildInputs` when present.
The scan reads code without running it. A **confirmed** check is explicit,
such as a top-level throw for a missing variable in a build script or
Next.js configuration. A **possible** input depends on an import, condition
or rendering path. Custom script runners, computed names and indirect
database calls can escape detection.

Review each finding before changing the manifest. Non-secret `NEXT_PUBLIC_*`
names are public build arguments. Keep runtime-only values out of the build.
Detection never enables private build inputs. A script-only hint does not
add a deployment variable. Declare it if needed. `init --update` preserves
your choices. Leave managed connection URLs out of the shell and env file.
If a Prisma page queries
Postgres during prerendering, setting a URL alone cannot provide network
access. Move the query to request time or use an isolated database reachable
by the builder. Never put a database URL in a public argument.

In 0.9, run these commands after `init` in the selected app. Replace
`CMS_TOKEN` with one name marked `approval-required`. Never pass its value.

```sh
epsylon fix --build-inputs
epsylon fix --build-input CMS_TOKEN
epsylon fix --build-input CMS_TOKEN --apply PREVIEW_ID
epsylon plan
```

Read the evidence and exact YAML diff before applying. With `--json`,
`data.environmentInputs` adds `decision` and `proposedDelivery` to the
source locations, requirements, observed phase and current delivery.
A required check in build or shared code can justify a private mount.
Shared code may load during both build and runtime. Verify the import path.
Only the selected app and its build dependencies contribute evidence.

Each approval changes one entry in `environment.variables`. It preserves
runtime settings or adds a private entry when missing. A new entry uses
`required: false` for runtime, but `build: true` requires the input on every
deployment. An explicit `build: false` stays in place. Optional, uncertain
and duplicate entries need manual review. Public arguments and runtime-only
values get no new access. Re-preview after any source or manifest edit.
Run `plan` again and check the BuildKit mounts before committing. Undo by
restoring the reviewed entry. A typical approved entry looks like this.

```yaml
- name: CMS_TOKEN
  required: true
  secret: true
  build: true
```

Supply the value with `deploy --env-file .env.production` or in the shell.
Every deploy requires it. Epsylon enables Coolify build secrets and mounts
the value for the build script using BuildKit. The application still receives
it at runtime. Use a recent Docker builder supporting secret environment
mounts and `COPY --exclude`. Keep secrets out of logs, static pages and
browser bundles. The builder may have no route to private Postgres.
A mount gives the app's build scripts access to its contents. Use only a
disposable database for validation. Never grant a build production database
access. Local `build` and `smoke` still reject database inputs at build time.

## Environment

Set these in the process environment. None of them are written to
`epsylon.yaml` or `.epsylon/`.

| Variable | Required | Role |
| --- | --- | --- |
| `COOLIFY_TOKEN` | yes | API token (`Authorization: Bearer`) with the **read, write and deploy** abilities. Never copied onto the application. |
| `COOLIFY_URL` | when `target.coolify.apiUrl` is null | Coolify origin, for example `https://coolify.example.com`. The client appends `/api/v1`. Use `https://`: `deploy` warns on `http://` to another machine, because the token and the secrets would cross the network in clear text. |
| `COOLIFY_DOMAIN` | yes | Public hostname. A bare hostname becomes `https://`. A path is rejected. |
| `EPSYLON_GIT_REPOSITORY` | yes | Git URL Coolify clones. With a deploy key, the SSH form (a github.com HTTPS URL is converted). |
| `EPSYLON_GIT_BRANCH` | yes | Branch that already contains `.epsylon/`. |
| `COOLIFY_PROJECT_UUID` | when the token sees more than one project | Project to create the application in. |
| `COOLIFY_SERVER_UUID` | when the token sees more than one server | Server that runs the application. |
| `COOLIFY_ENVIRONMENT_NAME` | no | Coolify environment name. Default `production`. |
| `COOLIFY_ENVIRONMENT_UUID` | no | Environment uuid. When set, the name is not sent. |
| `COOLIFY_PRIVATE_KEY_UUID` | for a private repository | Uuid of a private key stored in Coolify. Selects the deploy-key route. Not a secret; not written to `epsylon.yaml`. |

`target.coolify.apiUrl` in the manifest wins over `COOLIFY_URL`. With exactly
one visible project and one visible server, the uuid overrides are optional.

Values for `environment.variables` in the manifest are read from the process
environment at deploy time and sent to the application. A `secret: true` name
is locked in Coolify (`is_shown_once`). The lock is permanent. `COOLIFY_TOKEN`
is skipped even if the manifest lists it. A missing required value stops the
command before any create call. With Postgres, the connection variables are
`deploy`'s to set (see "Postgres" below): a value for one of them in the shell
stops the command.

### Application variables

Run `epsylon init --update` and `epsylon plan` after upgrading. Commit the
generated Compose file before deploying. Review the existing `required`
flags, which the update preserves. Set `required: false` for optional reads.
An unset optional variable stays absent from the container. A value already
configured on the host stays in place.

`init` skips platform names and reads found only in tests, scripts or tooling.
The runbook lists the `VERCEL_*` reads to replace. For both hosts, use
`--env-file` to supply `TZ`, `LANG` or proxy variables such as `HTTPS_PROXY`.
Epsylon ignores the deploying machine's shell values for those names.

### Values from a file (`--env-file`)

`--env-file <path>` reads the values from a dotenv file instead of the shell,
for example the output of `vercel env pull`:

```bash
vercel env pull .env.production --environment=production
epsylon deploy --env-file .env.production --wait
```

- Only the names in `environment.variables` are read. Other names,
  `COOLIFY_*` included, are ignored and listed on stderr by name; the API
  settings still come from the shell.
- With Postgres, the connection variables in the file (`DATABASE_URL`, and
  the others listed under "Postgres") are dropped too, and listed: the file
  holds the old database's URL, and `deploy` sets its own.
- For other application settings a non-empty shell value wins over the file.
- The file uses `KEY=value`, optional `export`, `#` comments, single quotes
  (literal) and double quotes (`\n` escapes, several lines). A malformed line
  stops the command before any call, with its line number. Values are never
  printed.
- The path is relative to the current directory, not to `--cwd`.
- **Keep the file out of git.** `deploy` warns when git tracks it: the values
  are then in the repository history, so rotate them.
- With `--json`, `data.envFile` lists `used`, `ignored` and `setByDeploy`
  names and `trackedByGit`.

## Private repository (deploy key)

Decision: [ADR-0007](adr/0007-private-git-source.md). Epsylon only passes the
uuid of a key that Coolify already holds; it never reads or sends key material.

One-time setup:

1. Generate a key pair for this repository only:
   `ssh-keygen -t ed25519 -N "" -C "coolify-deploy" -f coolify-deploy`
2. Add `coolify-deploy.pub` to the repository as a **read-only deploy key**
   (GitHub: Settings → Deploy keys; GitLab: Settings → Repository → Deploy keys).
3. Add the private key `coolify-deploy` to Coolify (Keys & Tokens → Private Keys),
   then copy its uuid. Delete the local private key file if you no longer need it.
4. Deploy with the key uuid and the repository:

```bash
export COOLIFY_PRIVATE_KEY_UUID=<key uuid from Coolify>
export EPSYLON_GIT_REPOSITORY=git@github.com:owner/repo.git
epsylon deploy --wait
```

`deploy` creates the application with `POST /api/v1/applications/private-deploy-key`.
A `https://github.com/owner/repo` URL is converted to `git@github.com:owner/repo.git`;
on another host, give the SSH form yourself (`git@host:path` or `ssh://…`).

Coolify fixes the key when it creates the application. `deploy` stops with
`DEPLOY_PREREQUISITE`, before changing anything, when:

- `COOLIFY_PRIVATE_KEY_UUID` is set but the saved application clones a public
  repository: delete it in Coolify (or set `target.coolify.applicationUuid` to
  `null`) and deploy again;
- the saved application uses a key but the variable is not set;
- Coolify does not know the key uuid (`404 Private Key not found.`).

A wrong deploy key on the repository shows up as a clone failure in the
deployment; `deploy --wait` reports it as a failed deployment.

## `target.coolify.applicationUuid`

The field starts as `null`.

The first `deploy` that creates an application writes **only** this field in
`epsylon.yaml`. Comments and every other field stay as they were. The printed
uuid is the Coolify application uuid. The JSON field that carries it is
`serviceUuid`.

A later `deploy` with that uuid updates the same application: git repository,
branch, compose location, and environment variables. The manifest file is left
unchanged. The public hostname is sent again only when Coolify does not already
report it.

Every `deploy` sends the environment variables first and then starts one
Coolify deployment (`POST /api/v1/deploy`), so each build sees the current
values. The command prints the deployment id (`deploymentUuid` in JSON).

By default `deploy` returns once the deployment is started. With `--wait`, it
follows that deployment until it ends, then requests the public URL until it
answers with a 2xx or 3xx status. Both steps share one deadline, `--timeout`
in seconds (default 900). The command exits 1 with `DEPLOY_FAILED` when the
deployment fails or is cancelled, or when the deadline passes; the message
names the deployment so you can read its logs in Coolify. With `--json`,
`data.wait` holds `deploymentStatus` and `probe` (`url`, `status`).

```bash
epsylon deploy --wait --timeout 600
```

Reads from the Coolify API (`GET`) are tried up to three times, 1 s then 2 s
apart, when the connection fails or Coolify answers 5xx; the error then says
how many attempts were made. Writes (`POST`, `PATCH`, `DELETE`) are sent once:
Coolify may have applied one whose answer was lost, so rerun `deploy` instead.

### Verify the application after deployment

```sh
epsylon deploy --wait --probe --probe-path /api/health/readiness --expect-status 200,204 --timeout 600 --json
```

Choose a public route that reads the database and returns an error when
the query fails. With `--probe`, Epsylon waits for this deployment to
finish, then checks the deployed hostname using the same DNS, server
placement, TLS and HTTP checks as `status --probe`. This replaces the
usual request to `/`. The host comes from the deployment. The defaults
are `/` and any 2xx or 3xx. Redirects are never followed. The example
rejects a redirect to a sign-in page.

Both path and status options require `--wait --probe`. The path is public
in the report. Never include a secret. The same path and code restrictions
as [status](#status) apply. Invalid combinations, including `--dry-run`,
exit 1 with `DEPLOY_PREREQUISITE` before any host write.

The check uses the remaining `--timeout` budget. There are at most 12
attempts, five seconds apart, with up to ten seconds per HTTPS request.
The first success stops the checks. The command never redeploys or rolls
back on a probe failure. A successful response cannot identify the serving
revision by itself.

| Outcome | Exit and follow-up |
| --- | --- |
| `ready` | 0. The host finished and the probe passed. |
| `not-run` | 1, `DEPLOY_FAILED`. Check the deployment ID. A failed, cancelled, skipped or unconfirmed rollout cannot pass through an older instance. |
| `dns-pending` or `certificate-pending` | 1, `PROBE_FAILED`. Verify all A and AAAA records, the public ingress and certificate issuance. |
| `unavailable` or `timeout` | 1, `PROBE_FAILED`. Check server read permissions, the public hostname and the remaining time. |
| `failed` | 1, `PROBE_FAILED`. Inspect the requested route, expected codes and application logs. |

After a wait failure, use `data.serviceUuid` and `data.deploymentUuid`
when assigned. `data.wait.deploymentStatus` reports the host outcome.
`data.health` adds `outcome`, `attempts` and the last `probe` with the
same fields as `status --probe`. A null probe means no result was available.
To repeat only the check, run

```sh
epsylon status --probe --probe-path /api/health/readiness --expect-status 200,204
```

### Troubleshoot an unavailable application

Read `data.diagnostic.stage`, `evidence` and `nextStep` or the corresponding
terminal lines. A finished deployment and an HTTP 500 can coexist.
For a persistent 5xx, Epsylon may make one optional read of the last 100
lines of the Coolify web service. With `status --probe` it only does this
for an attached domain with a finished latest deployment. Check timestamps
because container logs may cover earlier requests. The output contains
fixed guidance and observed status codes. Raw logs, request headers and
response bodies stay out of the report.

| Stage | What to check |
| --- | --- |
| `deployment` | Open the reported deployment and check the first failed build step. |
| `migration` | Verify the migration job and SQL history before restarting the web rollout. |
| `startup` | For `EADDRINUSE`, check the start command and the process listening on port 3000. |
| `database` | Prisma `P1001` indicates a connection problem. Verify the private database host, port and network from the app. For `P6001`, check the datasource protocol and generated client. |
| `environment` | Compare required runtime names in `epsylon.yaml`, the environment file and the container. |
| `http` or `unknown` | Verify routing and the exact request time. A 500 alone cannot establish a database failure. |

If `diagnostic.logs` is `unavailable` or `inconclusive`, check log access
and inspect the host panel. A missing permission leaves the original
failure and exit code intact.

### Hostname already used

When `COOLIFY_DOMAIN` is attached to another Coolify resource, Coolify answers
`409` and `deploy` stops with `DEPLOY_PREREQUISITE`, naming that resource. Use
another hostname, remove it from the other resource, or rerun with
`--take-over-domain`. That flag attaches the hostname anyway and prints a
warning (`domainConflicts` in JSON): Coolify does not remove it from the other
resource, which keeps receiving part of the traffic until you remove it there
or delete that resource.

An older value that is a Coolify **service** uuid is not an application.
`deploy` creates the application and replaces the field. It does not delete the
old service.

Coolify v4 may return a lowercase alphanumeric application id or an RFC UUID.
Both forms are saved in `target.coolify.applicationUuid`.

## Vercel crons (scheduled tasks)

For each entry of `vercel.crons`, `deploy` keeps one Coolify scheduled task on
the application ([ADR-0009](adr/0009-vercel-crons-as-coolify-scheduled-tasks.md)).
Each run calls the path inside the `app` container, as Vercel does:

```text
wget -q -O /dev/null --header="Authorization: Bearer $CRON_SECRET" 'http://127.0.0.1:3000/api/cron'
```

- The task is named `epsylon cron <path>` and keeps the Vercel schedule. A
  failed request (4xx, 5xx) marks the run failed in Coolify.
- `deploy` syncs the tasks after it starts the deployment: it creates the
  missing ones, updates a changed schedule, and deletes its tasks whose path
  left `vercel.json`. It never touches tasks created by hand, and never
  re-enables a task you paused or Coolify disabled.
- `init` declares `CRON_SECRET` as an optional secret when there are crons.
  Set it (in the shell or with `--env-file`) if the routes check the header.
- Coolify runs the schedules in the server's time zone; Vercel uses UTC.
  `deploy` warns when the server is not on UTC.
- A schedule that is not five fields, a path with a quote, a backslash or a
  space, or a path longer than about 165 characters stops `deploy` before any
  call.
- If the sync fails after the deployment started, `deploy` exits 1 and names
  the deployment; run it again to finish the sync.
- The runs need `wget` in the image. The generated `node:22-alpine` image has
  it; keep it if you replace the Dockerfile.

With `--json`, `data.crons` holds `tasks` (`path`, `schedule`, `taskUuid`,
`action`: `created`, `updated`, `unchanged` or `deleted`) and `warnings`.

## Schema migrations

For managed Postgres, run `epsylon init --update` on an existing project.
Review `database.migrations` before pushing. Use `prisma` for `prisma migrate
deploy`, `drizzle` for `drizzle-kit migrate`, or an argument list such as
`["node", "scripts/migrate.mjs"]` for a custom command. Commit migration
history, configuration and a lockfile including the CLI. Keep credentials
out of command arguments. Leave the field absent or set it to `null` to skip
migrations. Explicit `null` survives detection.

Save your work and review a separate
`package.json` proposal after `init`. Use the same app directory throughout.

```sh
epsylon fix --migrations
epsylon fix --migrations --apply PREVIEW_ID
epsylon fix --migrations
epsylon plan
```

Read the script changes, retained checks, SQL location and dedicated job
before applying. The usual split follows a single unconditional `build` or
`postinstall` migration, including simple package script calls and serial
`run-s` or `npm-run-all` lists. Named scripts stay available locally. With
a custom Prisma client output, generation may move to the builder so the
client survives the dependency stage. For `dotenv -c -- drizzle-kit migrate`,
verify that the job supplies the intended URL at runtime.

The saved managed Postgres job must match the installed CLI. Review
`prisma/migrations` or the Drizzle journal and SQL in `drizzle` or
`migrations`. A missing history, custom command, nested workspace, push,
reset or unresolved wrapper requires manual review. The command leaves
SQL, `epsylon.yaml` and lockfiles unchanged for that split. It never runs project scripts.
Undo by restoring just the reviewed script changes before deployment.

One conditional split is supported. For the reviewed Drizzle wrapper
`tsx lib/db/migrate && next build`, read both proposed edits. If the job
is absent, approve `database.migrations` in `epsylon.yaml` first, then run
`epsylon fix --migrations` again. Use the **new** ID to approve the
`package.json` edit. The build remains blocked between approvals. If the
exact job is already saved, only the script needs approval. Restore both
edits to undo the split. Review again after any wrapper, job or SQL change.

The job runs the original `lib/db/migrate.ts` with local `tsx` at the app
root. It retains dotenv loading, logging, the `POSTGRES_URL` check, Drizzle
history in `lib/db/migrations` and the error exit. Without a URL the script
skips successfully, which proves no migration. Compose requires the managed
URL before starting it. A job failure stops the web rollout.

With `--json`, `data.action: "manual"` and `data.reason` explain refusals.
Umami's `SKIP_DB_CHECK` bypasses all checks. `SKIP_DB_MIGRATION` skips only
the Prisma step. Preserve generation, connection and version checks, and
the direct URL fallback. Unknown branches, a different or disabled job,
incomplete history and BoxyHQ's `db push` stay blocked. See the
[isolated replays](spikes/reviewed-fixes-0.9.md).

For a manual split, replace `prisma migrate deploy && next build` with `next build`. Keep any
`prisma generate` step. Recognised database changes in the install or build
chain block `plan` and `deploy`. Inspect the script path in the warning
or `data.migrationRisks` from `init --json` or `plan --json`. A conditional
wrapper can skip migrations and still exit successfully. Resolve unknown
references, then move the reviewed command into `database.migrations`.
Make it fail if the connection is missing. Epsylon never copies a custom
command automatically. Review dynamic imports and shell expressions by hand.

Disable existing Git deployment hooks before pushing. Run `epsylon plan`,
commit and push the generated files, including
`.epsylon/docker-compose.migrate.yml`, then use `epsylon deploy --wait`.
The first deploy and each update run a separate application without a domain.
Keep its saved `target.coolify.migrationUuid`. If Coolify hides the existing
database URL, set the internal `DATABASE_URL` on this application when
prompted, then retry. Never put it in the manifest.

Epsylon disables automatic Git deployment when configuring both applications.
Run one deploy at a time and keep the branch unchanged until it finishes.
Even without `--wait`, a failed migration stops the web rollout. Check the
migration logs in Coolify before retrying. Use backward-compatible changes
because the old app keeps serving and Epsylon cannot undo SQL.

**Importing data** — The full dump in “Copy the data” includes the schema.
First set `database.migrations: null`, plan, commit, push and deploy to
provision an empty database. Keep traffic on the old site. Restore the dump
including migration history, verify it, then re-enable migrations, plan,
commit, push and deploy pending changes. See [ADR-0013](adr/0013-database-migrations-and-build-secrets.md).

## Postgres

Check the source with `SHOW server_version` before the first deployment.
Set `database.postgres.major` to an integer from 15 through 19, at least as
recent as the source, then run `epsylon plan`. For example, use `major: 18`
under `database.postgres` for a Postgres 18 source. The default is 16.
Only official Alpine images are available. Custom images with pgvector or
PostGIS are unsupported.

For 18 and later, verify that Coolify mounts `/var/lib/postgresql`.
Use a fresh local Compose volume when changing major. Epsylon never upgrades
a database. A mismatch stops deployment and appears as `database-version`
in `status --drift`. Check the image tag before correcting the manifest.

`init` checks Prisma providers, Drizzle dialects and database drivers.
MySQL and SQLite trigger a warning and disable managed Postgres.
`DATABASE_URL` alone still suggests Postgres. If that is wrong, set
`database.postgres.detected` to `false` and `database.migrations` to `null`.

When `init` detected Postgres, `deploy` keeps a standalone Coolify Postgres
beside the application ([ADR-0011](adr/0011-postgres-standalone-database-and-backups.md)),
so Coolify can back it up and restore it.

- The first `deploy` creates it before the application: `<project.name>-postgres`,
  `postgres:16-alpine` by default, user and database `epsylon`, **not public**, in the
  same project, environment and server. It saves its uuid in
  `target.coolify.databaseUuid`, adding the line after `applicationUuid` when
  the manifest has none. A database created before a later step fails is
  saved too.
- `deploy` generates the password and locks the connection settings on
  the application. It supplies `DATABASE_URL`, the known `POSTGRES_*` and
  `PG*` connection settings and any detected aliases `DATABASE_URL_UNPOOLED`,
  `DIRECT_URL` and `DIRECT_DATABASE_URL`. Replica URLs stay separate.
- On update, missing direct aliases use the existing connection. When
  Coolify hides its value, Compose supplies it from `DATABASE_URL` at
  runtime. If the API hides the deployed Compose file too, `status --drift`
  can only check explicit names and may still report a missing alias.
  If you use Prisma Accelerate, follow the direct client steps in
  `MIGRATION.md` before deploying.
- The application joins the destination's Docker network
  (`connect_to_docker_network`) and reaches the database on its uuid.
- Later deploys check the database and leave it alone. They stop with
  `DEPLOY_PREREQUISITE` when the uuid is not found, the database became
  public, or `DATABASE_URL` is missing from the application.
- They are two Coolify resources: deleting the application keeps the database
  and its data. Coolify shows the password on the database page.
- `deploy --json` adds `data.database` (`uuid`, `action`: `created` or
  `unchanged`); `status` shows the database and its state.

### Backups

With a `target.coolify.backup` block, `deploy` also keeps a Coolify backup
schedule on that database. Create the S3 storage in Coolify first (Storages):
Epsylon never creates one and never sees its keys.

```yaml
target:
  coolify:
    backup:
      storage: scw-fr-par   # Coolify S3 storage, by name or uuid
      schedule: "0 3 * * *" # five fields, the Coolify server's time zone
      retentionDays: 30     # how long Coolify keeps the dumps in S3
compliance:
  backup:
    destinationRegion: FR   # where the bucket is; must be in the EU
```

- Before any call, `deploy` stops with `DEPLOY_PREREQUISITE` when the
  schedule is not five fields, `retentionDays` is not above 0, Postgres was
  not detected, or `compliance.backup.destinationRegion` is missing or not in
  the EU. Before any write, it stops when no storage, or more than one, has
  that name or uuid, or when Coolify marks it unusable.
- The schedule belongs to Epsylon when it uploads to that storage. After the
  deployment started, `deploy` creates it (`save_s3`, `disable_local_backup`,
  one dump of the `epsylon` database), updates its schedule and S3 retention
  when they differ, and deletes a second schedule to the same storage. It
  never pauses or resumes one. Schedules to other storages are left alone.
- `deploy --json` adds `data.backup` (`uuid`, `storage`, `schedule`,
  `action`, `deleted`). `status` shows the last run, with the S3 key that
  `MIGRATION.md` ("Restore a backup") uses to restore it.
- The token needs no new ability. Restoring through the API needs `deploy`.
- `check`: `backups-eu` passes with evidence `mixed` instead of `declared`,
  because `deploy` keeps the schedule and refuses a non-EU region. `check`
  stays offline: it does not ask Coolify whether the schedule ran.

**Applications deployed with Epsylon 0.3 or earlier** have Postgres inside
their Compose file, with the data in its volume. `deploy` stops on them until
you move the data: follow "Move Postgres out of the Compose file" in
`MIGRATION.md`, which ends with `epsylon deploy --create-database`.

## Redis (`@vercel/kv`)

When `@vercel/kv` is detected, or `KV_URL` is in `environment.variables`,
`plan` adds a Valkey service named `kv` (`valkey/valkey:8-alpine`,
Redis-compatible) to `.epsylon/docker-compose.yml`: no published port, a
password, data in the `kv-data` volume. The app gets `REDIS_URL` (and `KV_URL`
when the manifest has it) as `redis://default:${KV_PASSWORD}@kv:6379`; the
password stays a Compose interpolation.

- `deploy` generates `KV_PASSWORD` once, when the application does not have
  it, and keeps it in Coolify. Set it in the shell only to choose it yourself.
- `REDIS_URL` and `KV_URL` come from the Compose file: a value in the shell
  stops `deploy`, and `--env-file` drops them (the file holds Upstash's URL).
- `@vercel/kv` uses Upstash's REST API, which Valkey does not have: the code
  moves to a Redis client. `MIGRATION.md` shows how, and how to copy keys.
- `database-not-public` and `data-volumes-identified` check the `kv` service
  like a database.

## Object storage (`@vercel/blob`)

`@vercel/blob` keeps files on Vercel. Epsylon does not run object storage:
move the files to an S3-compatible bucket at an EU provider, created by you.

- `init` declares `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_PUBLIC_URL`,
  and `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` as secrets, all optional,
  and `compliance.objectStorage.region: null`. `deploy` sends the values that
  are set, like any other variable.
- Set `compliance.objectStorage.region` to the bucket's region (`FR`,
  `fr-par`, `eu-west-3`). `check` reports it under `third-party-data-eu`,
  which also lists `@vercel/blob` while the package is installed, and fails a
  region outside the EU.
- `MIGRATION.md` ("Object storage") maps `put`, `del`, `list` and public URLs
  to the S3 API, gives a copy script, and says how to rewrite stored URLs.

## `status`

`epsylon status` reads the application saved in
`target.coolify.applicationUuid` and its most recent deployment. It needs
`COOLIFY_TOKEN` and the Coolify URL (`COOLIFY_URL` or
`target.coolify.apiUrl`), nothing else, and changes nothing.

```text
Coolify application svg06wty5jjopcsdtjactbcn.
Domains: https://app.example.com
Last deployment: gbobed72wcfngzg2l8lptaik (finished, 2026-12-07T14:20:00Z)
Cron /api/cron (0 5 * * *): enabled, last run success
```

With `--json`, `data` holds `host` (`coolify`), `applicationUuid`, `domains`, `lastDeployment`
(`deploymentUuid`, `status`, `createdAt`, or `null` before the first deployment),
and `crons`: Epsylon's scheduled tasks with `enabled`, `consecutiveFailures`,
`disabledReason` and `lastRun`.
Without a saved uuid the command stops with `DEPLOY_PREREQUISITE`; an
application Coolify no longer has is `DEPLOY_FAILED`.

### `status --probe`: is the hostname ready?

`--probe` checks a hostname before and after you move DNS. With no value it
probes the application's first domain; `--probe shop.example.com` probes
another one, for example the production domain still on Vercel.

```bash
epsylon status --probe shop.example.com
```

```text
Probe shop.example.com: ready.
  DNS: 203.0.113.7
  Server (Coolify server 203.0.113.7): 203.0.113.7
  Points to the server: yes
  GET / (expected 2xx/3xx)
  HTTPS: HTTP 200
  Certificate: valid, issued by Let's Encrypt R11, expires 2027-03-01T00:00:00.000Z
```

- **DNS**: every A and AAAA record of the hostname must be an address of the
  server. A leftover record (often an AAAA still pointing at Vercel) makes it
  not ready.
- **Server**: the address Coolify reports for the application's server. For
  Coolify's own machine (`host.docker.internal`) the probe uses the host of
  `COOLIFY_URL` instead and says so.
- **HTTPS**: by default, `GET /` without following redirects must answer 2xx or 3xx with a
  certificate trusted for that hostname. Until DNS points at the server, the
  Coolify proxy cannot get a certificate for it.

The probe reads DNS and HTTPS only; it never changes a DNS record. When the
hostname is not ready the command exits 1 with `PROBE_FAILED` and the reasons.
With `--json`, `data.probe` holds `hostname`, `addresses`, `server` (`host`,
`source`, `addresses`), `pointsToServer`, `https` (`status` and `certificate`:
`issuer`, `validTo`, `valid`, `error`; or `error`) and `ok`.

To check a database read, choose a public route that returns a failure
status when its query fails. The probe checks the HTTP status only.

```bash
epsylon status --probe --probe-path /api/health/readiness --expect-status 200,204 --json
```

Both options require `--probe`. The example uses the first application
domain. To choose another, pass `--probe shop.example.com`. The path must
start with one slash and use at most 2,048 characters. Use ASCII letters,
digits, `-`, `_`, `.`, `~` and single slashes between segments. Avoid `.`
and `..` segments. URLs, escapes, query strings and fragments are rejected.
Choose a public path without secrets because the result includes it.

`--expect-status` replaces the default with a comma-separated list of
codes from 200 to 599. The example fails on 307. Use `200,307` to accept
that redirect explicitly. The probe never follows it. HTTPS has a ten-second
deadline. DNS, server and certificate checks still apply.

In JSON, `data.probe.path` and `expectedStatuses` give the effective
path and accepted codes (an array or `"2xx/3xx"` by default).
`https.status` holds the observed code when available. `failureReason`
is null on success. A request failure sets `https.error`. The probe omits
response headers and bodies. Invalid options exit 1 with `DEPLOY_PREREQUISITE`.

### `status --drift`: does Coolify still match the manifest?

```bash
epsylon status --drift          # list the differences, exit 0
epsylon status --drift --strict # exit 1 with DRIFT_DETECTED when there is any
```

It reads the application, its variables, scheduled tasks, database and backup
schedule, and changes nothing. It reports:

- required variables of `epsylon.yaml`, and the ones `deploy` sets
  (`DATABASE_URL`…, `KV_PASSWORD`), that the application does not have. Names
  only: values are never read into the report. Variables added in Coolify are
  not reported, since Coolify adds its own;
- `COOLIFY_DOMAIN` not attached, and other domains attached in Coolify. Without
  `COOLIFY_DOMAIN` in the environment, domains are skipped and the report says
  so;
- cron tasks that are missing, have another schedule or container, have no
  cron in `vercel.crons`, or are disabled;
- the database missing or public, and the backup schedule missing, changed or
  disabled.

`--json` puts them in `data.drift` (`items`: `kind`, `item`, `detail`;
`skipped`). A later `deploy` fixes most of them; a disabled task or schedule
stays disabled until you resume it in Coolify. `--strict` is for CI, after the
cutover.

## Production cutover

`MIGRATION.md` ends with a "Cutover" checklist built from the manifest. Epsylon
never changes DNS; the steps are yours:

1. Replace the blocking vendor services, if any.
2. Lower the DNS TTL of the production records to 300 s a day ahead.
3. Deploy on a test hostname (`COOLIFY_DOMAIN=app.<ip-with-dashes>.sslip.io`),
   then `epsylon deploy --wait` and `epsylon status --probe`. With crons, the
   Coolify tasks start at once: pause the ones with side effects until the
   switch.
4. With routing in `vercel.json`, import `.epsylon/vercel-routing.mjs` in
   `next.config` and try it.
5. With Postgres, freeze writes on Vercel and follow "Copy the data".
6. Run `epsylon deploy` with `COOLIFY_DOMAIN` set to the production hostname,
   without `--wait`: it cannot answer from Coolify before DNS moves.
7. Point the hostname at the server (`A`, and `AAAA` if the server has IPv6)
   and remove the Vercel records.
8. Run `epsylon status --probe <production hostname>` until it says `ready`.
9. Remove the Vercel crons and resume the Coolify tasks you paused.
10. Keep Vercel running until the old TTL has passed twice, then remove the
    domain there; raise the TTL again.

To roll back, point DNS at Vercel again. With Postgres, data written on Coolify
after the switch has to be copied back.

## `check --strict` in CI

Default `check` exits 0 when every rule is `pass`, `not_applicable`, or
`unverifiable`. A rule stays `unverifiable` when the evidence it needs is
missing, which is common before `compliance.*` is filled in.

`epsylon check --strict` is the CI form. An `unverifiable` result on a rule
whose severity is `error` fails the command (exit 1, JSON status `error`).
The rule's own outcome stays `unverifiable`. Summary counts do not change.
With `--json`, `data.strict` is `true`.

```bash
epsylon check --strict --json
```

Use that in a release pipeline so a missing EU hosting region, or another
error-severity gap, does not pass as a green build. A GitHub Actions workflow
to copy is in [ci/github-actions.md](ci/github-actions.md).

## What this guide does not do

Changing DNS records (see "Production cutover" for the steps) and a GitHub App
source are outside this flow. Epsylon
does not copy database data either: with a detected Postgres, `MIGRATION.md`
("Copy the data") gives the `pg_dump` and import steps and a row count check
to run yourself. TLS is the Coolify proxy
terminating `https://` for `COOLIFY_DOMAIN`. Epsylon does not provision that
proxy.
