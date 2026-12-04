# Coolify 0.1 dogfood runbook (issue #42)

Operator steps after Coolify v4 is installed. Secrets stay in the shell or `~/.epsylon-coolify.env`; never commit tokens.

## Dogfood application repository

Public Next.js repo with `output: "standalone"` in `next.config` and generated artefacts on the deploy branch:

- https://github.com/Pretorya/epsylon-dogfood-app

From a clone of Epsylon on `dev`:

```bash
source ~/.epsylon-coolify.env   # or export variables manually
EPSYLON=/path/to/Epsylon
APP=/path/to/epsylon-dogfood-app

node $EPSYLON/dist/cli.js init --cwd "$APP"
node $EPSYLON/dist/cli.js plan --cwd "$APP"
node $EPSYLON/dist/cli.js check --cwd "$APP"

cd "$APP"
git add epsylon.yaml .epsylon/
git commit -m "chore(epsylon): init and plan artifacts for Coolify dogfood"
git push origin main
```

Generated Compose uses `expose` for the app port so `check` passes before Coolify attaches the public hostname.

## Deploy environment

| Variable | Example (dogfood) |
| --- | --- |
| `COOLIFY_URL` | `http://YOUR_IP:8000` |
| `COOLIFY_DOMAIN` | `app.YOUR-IP-WITH-DASHES.sslip.io` |
| `EPSYLON_GIT_REPOSITORY` | `https://github.com/Pretorya/epsylon-dogfood-app.git` |
| `EPSYLON_GIT_BRANCH` | `main` |
| `COOLIFY_PROJECT_UUID` | When the token sees more than one project |

## Deploy twice (acceptance)

```bash
node $EPSYLON/dist/cli.js deploy --cwd "$APP"
curl -sS -o /dev/null -w "%{http_code}\n" "https://$COOLIFY_DOMAIN/"
node $EPSYLON/dist/cli.js deploy --cwd "$APP"
```

First run: creates the Coolify application and writes `target.coolify.applicationUuid` in `epsylon.yaml`. Second run: updates the same application.

Optional JSON: `node $EPSYLON/dist/cli.js deploy --cwd "$APP" --json`