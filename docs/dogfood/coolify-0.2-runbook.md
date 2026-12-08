# Coolify 0.2 dogfood runbook (issue #72)

Live checks for what 0.2 adds and what was only tested against a fake Coolify:
`deploy --wait`, `status`, `NEXT_PUBLIC_*` at build time, a private repository
through a deploy key, and the create/update/delete lifecycle. Secrets stay in
`~/.epsylon-coolify.env` or the shell; the scripts never print the token.

Run everything from a clone of Epsylon on `dev`, after `pnpm install`.

## 1. Lifecycle (`pnpm test:coolify`)

Needs a hostname used only by this test (a create takes it over):

```bash
set -a; source ~/.epsylon-coolify.env; set +a
EPSYLON_INTEGRATION_DOMAIN=itest.<ip-with-dashes>.sslip.io pnpm test:coolify
```

Expected: 2 tests passed. The application it creates is deleted at the end.

## 2. Public dogfood app

[`scripts/dogfood-deploy-check.mjs`](../../scripts/dogfood-deploy-check.mjs)
on `~/epsylon-dogfood-app` (public, `COOLIFY_DOMAIN` from the env file).

```bash
node scripts/dogfood-deploy-check.mjs prepare --app ~/epsylon-dogfood-app
git -C ~/epsylon-dogfood-app push
node scripts/dogfood-deploy-check.mjs run --app ~/epsylon-dogfood-app --fresh
```

`--fresh` creates a second application on the same hostname: delete the
previous one in Coolify first, or the create stops on the domain conflict
(`409`, see [deploy.md](../deploy.md#hostname-already-used)).

`prepare` adds `/epsylon-check` (runtime `EPSYLON_CHECK`) and `/epsylon-build`
(`NEXT_PUBLIC_EPSYLON_BUILD`, rendered once by `next build`), declares both
variables, runs `plan`, and commits. `run --fresh` creates an application,
then updates it. For each deploy it checks:

- one Coolify deployment, finished, the one `deploy` printed;
- `/epsylon-check` serves the runtime value sent by that deploy;
- `/epsylon-build` serves the same value, so the build argument reached `next build`;
- `deploy --wait` returned after a finished deployment and a 2xx/3xx answer;
- `epsylon status` shows that application and that deployment.

Expected: `All checks passed.` (14 checks).

## 3. Private repository (deploy key)

One-time setup (manual, see [deploy.md](../deploy.md#private-repository-deploy-key)):

1. Make a **private** copy of the dogfood app, for example `epsylon-dogfood-private`,
   prepared with step 2's `prepare` and pushed.
2. Generate a key pair, add the public key as a read-only deploy key on that
   repository, add the private key in Coolify, and note its uuid.
3. Pick a second hostname so the public app keeps its own.

```bash
COOLIFY_PRIVATE_KEY_UUID=<key uuid> \
EPSYLON_GIT_REPOSITORY=git@github.com:<owner>/epsylon-dogfood-private.git \
COOLIFY_DOMAIN=private.<ip-with-dashes>.sslip.io \
node scripts/dogfood-deploy-check.mjs run --app ~/epsylon-dogfood-private --fresh
```

Expected: the step 2 checks plus `the application clones with the deploy key`
(16 checks).

## 4. Record and release

Paste the outputs of steps 1 to 3 into #72. Then follow the 0.1.1 promotion
pattern ([release 0.1.1](../release/0.1.1.md)): release prep PR into `dev`
(version 0.2.0, CHANGELOG, `docs/release/0.2.0.md`), `dev` → `staging` →
`main`, tag `v0.2.0`, `npm publish`, GitHub release.

Done for 0.2.0: [report in #72](https://github.com/Pretorya/Epsylon/issues/72#issuecomment-7511210555),
[release 0.2.0](../release/0.2.0.md).

## Older release

`run --cli "npx --yes epsylon@0.1.1"` runs only what that release supports
(no `--wait`, no `status`) and still checks one deployment per deploy and both
served values.
