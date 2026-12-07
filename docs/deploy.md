# Deploy a Next.js app to Coolify

`init`, `plan`, `check`, and `deploy` are implemented. This guide is the path
from a Next.js repository to an HTTPS application on Coolify. It does not
certify GDPR compliance. `check` reports technical gaps only.

Run the CLI from this repository until the npm package is published:

```bash
pnpm install
pnpm build
node dist/cli.js --help
```

`pnpm dev` runs the same commands through `tsx`.

## Order

```bash
pnpm dev init
pnpm dev plan
pnpm dev check
# commit and push .epsylon/ before deploy
pnpm dev deploy
```

| Command | Result |
| --- | --- |
| `init` | Writes `epsylon.yaml`. Refuses a repository that is not Next.js. `--force` overwrites an existing manifest. |
| `plan` | Writes `.epsylon/Dockerfile`, `.epsylon/docker-compose.yml`, and `.epsylon/MIGRATION.md`. Secret values are not written. |
| `check` | Evaluates the bundled rules and prints a report. `--report` also writes `.epsylon/COMPLIANCE.md`. |
| `deploy` | Creates or updates one Coolify application and saves its uuid. |

Every command accepts `--json` (one JSON object on stdout, no human prose) and
`--cwd <path>`.

## What Coolify builds

`deploy` does not upload the Compose file. It creates a Coolify application
with build pack `dockercompose`. Coolify clones a **public** git repository and
reads `/.epsylon/docker-compose.yml` from that clone. Postgres stays in the
same file when `plan` detected it.

Commit and push `.epsylon/` on the branch you name below before the first
`deploy`. Coolify cannot build a file that is only on your machine.

The generated app service uses `build.context: .` and
`dockerfile: .epsylon/Dockerfile`. Coolify resolves that context from the
repository root. A local build uses the same directory:

```bash
docker compose --project-directory . -f .epsylon/docker-compose.yml build
```

## Environment

Set these in the process environment. None of them are written to
`epsylon.yaml` or `.epsylon/`.

| Variable | Required | Role |
| --- | --- | --- |
| `COOLIFY_TOKEN` | yes | API token (`Authorization: Bearer`). Never copied onto the application. |
| `COOLIFY_URL` | when `target.coolify.apiUrl` is null | Coolify origin, for example `https://coolify.example.com`. The client appends `/api/v1`. |
| `COOLIFY_DOMAIN` | yes | Public hostname. A bare hostname becomes `https://`. A path is rejected. |
| `EPSYLON_GIT_REPOSITORY` | yes | Public git URL Coolify clones. |
| `EPSYLON_GIT_BRANCH` | yes | Branch that already contains `.epsylon/`. |
| `COOLIFY_PROJECT_UUID` | when the token sees more than one project | Project to create the application in. |
| `COOLIFY_SERVER_UUID` | when the token sees more than one server | Server that runs the application. |
| `COOLIFY_ENVIRONMENT_NAME` | no | Coolify environment name. Default `production`. |
| `COOLIFY_ENVIRONMENT_UUID` | no | Environment uuid. When set, the name is not sent. |

`target.coolify.apiUrl` in the manifest wins over `COOLIFY_URL`. With exactly
one visible project and one visible server, the uuid overrides are optional.

Values for `environment.variables` in the manifest are read from the process
environment at deploy time and sent to the application. A `secret: true` name
is locked in Coolify (`is_shown_once`). The lock is permanent. `COOLIFY_TOKEN`
is skipped even if the manifest lists it. A detected Postgres database also
needs `POSTGRES_PASSWORD`. A missing required value stops the command before
any create call.

Private repositories are not supported. Coolify's GitHub App and deploy-key
application routes are out of this guide.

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

An older value that is a Coolify **service** uuid is not an application.
`deploy` creates the application and replaces the field. It does not delete the
old service.

Coolify v4 may return a lowercase alphanumeric application id or an RFC UUID.
Both forms are saved in `target.coolify.applicationUuid`.

## `check --strict` in CI

Default `check` exits 0 when every rule is `pass`, `not_applicable`, or
`unverifiable`. A rule stays `unverifiable` when the evidence it needs is
missing, which is common before `compliance.*` is filled in.

`epsylon check --strict` is the CI form. An `unverifiable` result on a rule
whose severity is `error` fails the command (exit 1, JSON status `error`).
The rule's own outcome stays `unverifiable`. Summary counts do not change.
With `--json`, `data.strict` is `true`.

```bash
pnpm dev check --strict --json
```

Use that in a release pipeline so a missing EU hosting region, or another
error-severity gap, does not pass as a green build. A GitHub Actions workflow
to copy is in [ci/github-actions.md](ci/github-actions.md).

## What this guide does not do

DNS records, a private git source, Dokploy, and copying database data are
outside this flow. TLS is the Coolify proxy
terminating `https://` for `COOLIFY_DOMAIN`. Epsylon does not provision that
proxy.
