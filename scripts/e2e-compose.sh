#!/usr/bin/env bash
# Runs epsylon init + plan on test/e2e/next-postgres-app, builds and starts the
# generated Compose stack, and checks that the app answers and reaches Postgres
# (issue #70). Needs Docker with the Compose plugin, and a built dist/.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cli="$root/dist/cli.js"
work="$(mktemp -d)"
project="epsylon-e2e-$$"
# Postgres is a standalone Coolify database in production (ADR-0011); the local file adds it here.
compose=(docker compose --project-name "$project" --project-directory "$work" -f "$work/.epsylon/docker-compose.yml" -f "$work/.epsylon/docker-compose.local.yml")

cleanup() {
  status=$?
  if [ "$status" -ne 0 ] && [ -f "$work/.epsylon/docker-compose.yml" ]; then
    echo "--- compose logs ---"
    "${compose[@]}" logs --no-color || true
  fi
  if [ -f "$work/.epsylon/docker-compose.yml" ]; then
    "${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true
  fi
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

[ -f "$cli" ] || { echo "dist/cli.js is missing: run pnpm build first" >&2; exit 1; }

cp -R "$root/test/e2e/next-postgres-app/." "$work"
node "$cli" init --cwd "$work"
node "$cli" plan --cwd "$work"

# Throwaway values for this run only. The generated files contain names, not values.
POSTGRES_PASSWORD="$(node -e 'console.log(require("node:crypto").randomBytes(16).toString("hex"))')"
export POSTGRES_PASSWORD
export DATABASE_URL="postgres://epsylon:${POSTGRES_PASSWORD}@postgres:5432/epsylon"
# Inlined by next build into the prerendered home page: proves the Compose build argument (#91).
export NEXT_PUBLIC_E2E_BUILD="e2e-$$-${RANDOM}"

# --project-directory and -f as in the generated MIGRATION.md, so the runbook command is what gets tested.
"${compose[@]}" up --build --detach --wait --wait-timeout 300

# The app port is exposed on the Compose network only, so probe from inside.
for attempt in $(seq 1 30); do
  if body="$("${compose[@]}" exec -T app wget -qO- http://127.0.0.1:3000/api/health 2>/dev/null)" \
    && [ "$body" = "ok" ]; then
    echo "ok - app answers and reaches Postgres (attempt $attempt)"
    "${compose[@]}" exec -T app wget -qO- http://127.0.0.1:3000/ | grep -q "epsylon e2e build=${NEXT_PUBLIC_E2E_BUILD}"
    echo "ok - home page renders the NEXT_PUBLIC_* value passed at build time"
    exit 0
  fi
  sleep 2
done
echo "app did not answer ok on /api/health" >&2
exit 1
