# Contributing

## Branches

| Branch           | Role                                                                                   | Receives changes from          |
| ---------------- | -------------------------------------------------------------------------------------- | ------------------------------ |
| `main`           | Released code. Never touched directly                                                  | `staging`, by pull request     |
| `staging`        | Release candidate, validated before going to `main`                                    | `dev`, by pull request         |
| `dev`            | Integration branch, where finished work lands                                          | Work branches, by pull request |
| `<type>/<topic>` | One branch per piece of work (`feat/init-detect-nextjs`, `docs/…`, `fix/…`, `chore/…`) | Created from `dev`             |

Changes always flow in one direction:

```
<type>/<topic> ──PR──► dev ──PR──► staging ──PR──► main
```

A fix needed on `staging` or `main` is made on a work branch from `dev` and promoted like any other
change, so the three branches never diverge.

## Workflow

```bash
git switch dev && git pull
git switch -c feat/my-change
# work, commit
git push -u origin feat/my-change
gh pr create --base dev
```

CI (lint, type check, tests, build on Node 24 and 26) runs on every pull request and on every push to
`dev`, `staging` and `main`. Merge only when it is green.

## Closing an issue

GitHub closes an issue named with `Fixes`, `Closes`, or `Resolves` only when the pull request
targets the default branch. Here that branch is `main`, and finished work lands on `dev` first.
`.github/workflows/close-issues.yml` closes those issues when the pull request is merged into
`dev`. Write the keyword once per issue in the pull request description or a commit message, for
example `Fixes #123`. A keyword inside a code span is ignored. This workflow does not run on the
promotion from `dev` to `staging` or `main`.

## Local safeguard

`pnpm install` sets `core.hooksPath` to `.githooks`, whose `pre-push` hook refuses direct pushes to
`main` and `staging`. It protects against mistakes only: it runs on your machine and can be bypassed
with `git push --no-verify`.

## Checks

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm test:coverage   # same tests, fails under the coverage floor
pnpm build
pnpm test:pack   # pack, install and run the npm tarball
pnpm test:compose   # needs Docker: build and start the generated Compose stack
```

## Coolify integration test

`pnpm test:coolify` runs `test/deploy.integration.test.ts` against a real Coolify. It
creates an application from a branch that already holds `.epsylon/`, checks that the
environment variables reached Coolify and that a deployment started, updates it, then
deletes it (also when an assertion fails). It is skipped unless these are set:

| Variable                                       | Role                                                                                                                                                                                                           |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COOLIFY_URL`, `COOLIFY_TOKEN`                 | API access (read-only project listing needs only these). For the lifecycle, the token needs the **read, write, deploy, and delete** permissions; the test checks `delete` first and creates nothing without it |
| `EPSYLON_INTEGRATION_DOMAIN`                   | Hostname **used only by this test**. A create takes the hostname over, so never reuse the `COOLIFY_DOMAIN` of a real application                                                                               |
| `EPSYLON_GIT_REPOSITORY`, `EPSYLON_GIT_BRANCH` | Public repository and branch with `.epsylon/` and a Compose service named `app` (the dogfood app works)                                                                                                        |
| `COOLIFY_PROJECT_UUID`, `COOLIFY_SERVER_UUID`  | When the token sees more than one                                                                                                                                                                              |

```bash
set -a; source ~/.epsylon-coolify.env; set +a
EPSYLON_INTEGRATION_DOMAIN=itest.<your-ip-with-dashes>.sslip.io pnpm test:coolify
```

The `Coolify integration` workflow runs the same test on demand (Actions → Run workflow)
with repository secrets `COOLIFY_URL` and `COOLIFY_TOKEN` and repository variables for the
rest. A `COOLIFY_URL` on plain `http://` sends the token unencrypted from GitHub's runners;
prefer an HTTPS URL for the API.
