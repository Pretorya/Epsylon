# Spike: environment timing on create and redeploy on update

| | |
| --- | --- |
| **Date** | 2026-12-07 |
| **Status** | Done. Both doubts were real in the code; the fix (#59) is verified on a live Coolify |
| **Issue** | [#58](https://github.com/Pretorya/Epsylon/issues/58) |
| **Fix** | [#59](https://github.com/Pretorya/Epsylon/issues/59) (PR #87), plus the create URL fix (PR #89) |

## Questions

1. The application was created with `instant_deploy: true` and the environment
   variables were pushed afterwards. Did the first build run without them?
2. An update sent `PATCH /applications/{uuid}` with `instant_deploy: true`. Did
   Coolify start a deployment on `PATCH`?

## What the code shows

From Coolify `main` at `d79e91c`, `ApplicationsController` (details in
[coolify-private-repositories.md](./coolify-private-repositories.md#side-findings-for-58-and-59)):

1. **Yes.** `create_application` calls `queue_application_deployment` before it
   answers `201`. Epsylon 0.1 sent the variables after that answer.
2. **Yes, but too early.** `update_by_uuid` also queues a deployment when
   `instant_deploy` is true, before it answers. Epsylon 0.1 sent the variables
   after the `PATCH`, so a redeploy could build with the previous values.

The fix drops `instant_deploy`, sends the variables, then starts one deployment
with `POST /api/v1/deploy?uuid=…`.

## Live check

[`scripts/dogfood-deploy-check.mjs`](../../scripts/dogfood-deploy-check.mjs) on
the dogfood app, with #87 and #89 applied. `prepare` adds a route that prints
`EPSYLON_CHECK` at request time; `run --fresh` deploys twice with two values.

```text
Deploy 1: EPSYLON_CHECK=round1-1796599685340
Deploy 1: application svg06wty5jjopcsdtjactbcn (created)
Deploy 1: epsylon reported deployment hutj0bee8g2ne2stsktbwrrs
Deploy 1: 1 new Coolify deployment(s): hutj0bee8g2ne2stsktbwrrs=finished
Deploy 1: https://app.5-222-75-234.sslip.io/epsylon-check answered "round1-1796599685340"

Deploy 2: EPSYLON_CHECK=round2-1796599685340
Deploy 2: application svg06wty5jjopcsdtjactbcn
Deploy 2: epsylon reported deployment gbobed72wcfngzg2l8lptaik
Deploy 2: 1 new Coolify deployment(s): gbobed72wcfngzg2l8lptaik=finished
Deploy 2: https://app.5-222-75-234.sslip.io/epsylon-check answered "round2-1796599685340"

All checks passed.
```

On create and on update, each `deploy` started exactly one deployment, the one
Epsylon printed, and the app served the value sent by that same command.

The first attempt failed with `Coolify API 422` on create: since 0.1 (#53)
`deploy` sent `owner/repo`, which the create route rejects. PR #89 fixes it.

## Not checked live

- The old behaviour itself. The race in 0.1.0 is shown by the code, not
  reproduced. To reproduce it on an existing application:
  `node scripts/dogfood-deploy-check.mjs run --app <app> --cli "npx --yes epsylon@0.1.0"`
  (without `--fresh`: a 0.1.0 create fails on the URL first).
- Build-time variables. The check reads a variable at request time. The
  generated Dockerfile and Compose file pass no build arguments, so
  `NEXT_PUBLIC_*` values do not reach `next build`. Tracked separately.

## Reusing the script

Needs a pushed app prepared once with `prepare`, the usual `COOLIFY_*` and
`EPSYLON_GIT_*` variables (or `~/.epsylon-coolify.env`), and Node 24. The token
is never printed. It now also checks `deploy --wait`, `status`, build-time
`NEXT_PUBLIC_*`, and a deploy key: see the
[0.2 dogfood runbook](../dogfood/coolify-0.2-runbook.md).
