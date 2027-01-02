# Epsylon

English · [Français](README.fr.md)

Migrate a Vercel-hosted Next.js app to sovereign European infrastructure with
[Coolify](https://coolify.io) or [Dokploy](https://dokploy.com), with
technical GDPR checks along the way. Deploy locally with self-hosted
Dokploy or select an [existing server](docs/deploy-dokploy.md#server-selection)
on self-hosted Dokploy or Dokploy Cloud.

Install [Epsylon 0.9.0](docs/release/0.9.0.md) with
`npm install -g epsylon@0.9.0` on Node.js 24 or later.
Run `epsylon doctor` before generating files and
`epsylon deploy --dry-run` to preview changes using authenticated reads.
See the [Coolify guide](docs/deploy.md) ([français](docs/deploy.fr.md))
for environment variables and `target.coolify.applicationUuid`. For Dokploy,
run `epsylon init --target dokploy` and follow
[docs/deploy-dokploy.md](docs/deploy-dokploy.md)
([français](docs/deploy-dokploy.fr.md)).

## Commands

To run `check` on every pull request, copy the workflow in
[docs/ci/github-actions.md](docs/ci/github-actions.md).

| Command          | What it does                                                                             |
| ---------------- | ---------------------------------------------------------------------------------------- |
| `epsylon doctor` | Checks local tools and project compatibility without writing files                       |
| `epsylon fix`    | Review Next.js settings, migration hooks, private build inputs and npm lock repairs      |
| `epsylon init`   | Analyses your repository and writes `epsylon.yaml`                                       |
| `epsylon plan`   | Generates a `Dockerfile`, a `docker-compose.yml` and a migration runbook                 |
| `epsylon check`  | Runs technical compliance checks (hosting region, secrets, TLS, backups…)                |
| `epsylon build`  | [Build locally](docs/deploy.md#local-image) and optionally test startup with `--smoke`.  |
| `epsylon deploy` | Preview changes with `--dry-run`. Use `--wait` on a real deploy for failure diagnostics. |
| `epsylon status` | Shows the application, its domains and its last deployment                               |

Try [`epsylon build --auto`](docs/deploy.md#experimental-automatic-build)
to enable standalone output in a temporary copy. This experimental option
keeps a successful image locally and removes the copy. Future deployments
use your Git revision. To keep the edit, review the `epsylon fix` diff,
run `epsylon fix --apply <preview-id>` and regenerate the plan.

Every command accepts `--json` for CI or other tools. In a release pipeline,
run `epsylon check --strict` so an unverifiable error-severity rule fails the
build. Add `--report` to also write `.epsylon/COMPLIANCE.md`, a Markdown
summary of every rule you can hand to whoever reviews data protection. See
[docs/deploy.md](docs/deploy.md).

`epsylon check` helps you spot technical gaps. It does not certify GDPR compliance.

## Local diagnostics

In 0.9, `epsylon doctor` groups deployment blockers, warnings and unchecked
steps. Use `--build-result` with [a saved local smoke result](docs/deploy.md#deployment-readiness)
to verify build and startup evidence. `epsylon check` separately evaluates
technical compliance rules.

Run `epsylon doctor` before `init` or `epsylon doctor --cwd apps/web --json`
from a workspace. Exit 1 means a blocking error. Warnings and skipped
checks alone return 0. See [how to read the report](docs/deploy.md#local-diagnostics).

Use `epsylon doctor --build-log ./build.log`
to [diagnose SWC and Prisma downloads](docs/deploy.md#restricted-swc-and-prisma-downloads)
from a private local log.
Use [`epsylon fix --lockfile`](docs/deploy.md#reviewed-npm-lockfile-repair)
for a stale standalone npm lock. For restricted local builds, review the
[`--artifact-proxy` prerequisites](docs/deploy.md#approved-artifact-proxy).

Run `epsylon fix` in the app directory.
[Review the masked diff](docs/deploy.md#nextjs-standalone-output) before
running `epsylon fix --apply PREVIEW_ID` there. Only the selected Next.js
config can change in this mode. After `init`, review a separate
[`epsylon fix --migrations` proposal](docs/deploy.md#schema-migrations)
for the job and build scripts. Use [`epsylon fix --build-inputs`](docs/deploy.md#server-variables-during-the-build)
to review private build access one name at a time.
The earlier `epsylon init --fix-next` command remains available for Next.js settings.

When upgrading, keep your saved service IDs and review
`epsylon init --update --dry-run`. A migration hidden in an install or
build script can now stop `plan`. Follow the [upgrade steps](docs/release/upgrade-0.9.md)
before deploying.

## Test before deploying

After `epsylon init` and `epsylon plan`, review the scripts and supply
test inputs only. With local Docker, adapt the probe to a public route
in your app. Save the result outside the checkout for `doctor` to read.

```sh
result=$(mktemp)
epsylon build --smoke --probe-path /api/health --expect-status 200 --json > "$result"
epsylon doctor --build-result "$result" --json
```

With managed PostgreSQL the test starts an empty database and runs the
planned migration job. Unset external connection variables before testing.
The CLI removes test resources afterward. An HTTP success alone cannot
verify the data or the remote deployment.

For the remote deployment, choose a public route that reads the database and fails when
expected data is missing. Adapt this optional check to your application.
Requiring HTTP 200 rejects a redirect to a sign-in page.

```sh
epsylon deploy --wait --probe --probe-path /api/health --expect-status 200
epsylon status --probe --probe-path /api/health --expect-status 200
```

## pnpm workspaces

Run `epsylon init` at the workspace root to list Next.js apps. Choose one
with `epsylon init --cwd apps/web`. Run subsequent commands in `apps/web`,
where Epsylon writes `epsylon.yaml` and `.epsylon/`. Commit the root
`pnpm-lock.yaml` and set `outputFileTracingRoot` in the app's Next.js
configuration to the absolute workspace root alongside `output: "standalone"`.
See [workspace builds](docs/adr/0014-pnpm-workspaces.md).

If you use `vercel.ts`, check crons, redirects, headers and rewrites
in the manifest manually. Epsylon never executes that configuration.

## Development

Requires Node.js 24 or later and pnpm.

```bash
pnpm install
pnpm dev --help   # run the CLI from source
pnpm test
pnpm lint
pnpm build
```

Work happens on branches merged into `dev`, then promoted to `main`: see
[CONTRIBUTING.md](CONTRIBUTING.md).

**Architecture (canonical, English):** [`docs/adr/`](docs/adr).

Older design notes (French) live in [`docs/`](docs); they are being aligned with the ADRs.

## License

[Apache 2.0](LICENSE)
