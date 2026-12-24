#!/usr/bin/env bash
# Build each generated stack and query Postgres from the standalone runner.
# Needs Docker with the Compose plugin and a built dist/.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cli="$root/dist/cli.js"
[ -f "$cli" ] || { echo "dist/cli.js is missing: run pnpm build first" >&2; exit 1; }

if [ "$#" -eq 0 ]; then
  for app in next-postgres-app prisma-npm prisma-pnpm; do
    bash "$0" "$app"
  done
  exit 0
fi

echo "--- $1 ---"
work="$(mktemp -d)"
project="epsylon-e2e-$1-$$"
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

case "$1" in
  next-postgres-app) cp -R "$root/test/e2e/next-postgres-app/." "$work" ;;
  prisma-npm|prisma-pnpm)
    fixture="$root/test/fixtures/next-prisma"
    cp -R "$fixture"/{app,prisma,.env.example,package.json,next.config.mjs} "$work"
    if [ "$1" = prisma-npm ]; then
      cp "$fixture/package-lock.json" "$work"
    else
      cp "$fixture/pnpm-lock.yaml" "$work"
    fi
    ;;
  *) echo "Unknown app: $1" >&2; exit 1 ;;
esac
node "$cli" init --cwd "$work"
node "$cli" plan --cwd "$work"

# Throwaway values for this run only. The generated files contain names, not values.
POSTGRES_PASSWORD="$(node -e 'console.log(require("node:crypto").randomBytes(16).toString("hex"))')"
export POSTGRES_PASSWORD
export DATABASE_URL="postgres://epsylon:${POSTGRES_PASSWORD}@postgres:5432/epsylon"
# Inlined by next build into the prerendered home page: proves the Compose build argument (#91).
export NEXT_PUBLIC_E2E_BUILD="e2e-$$-${RANDOM}"
unset EPSYLON_OPTIONAL_MISSING DIRECT_DATABASE_URL
export EPSYLON_OPTIONAL_PRESENT=provided

# --project-directory and -f as in the generated MIGRATION.md, so the runbook command is what gets tested.
"${compose[@]}" up --build --detach --wait --wait-timeout 300

# The app port is exposed on the Compose network only, so probe from inside.
for attempt in $(seq 1 30); do
  if body="$("${compose[@]}" exec -T app wget -qO- http://127.0.0.1:3000/api/health 2>/dev/null)" \
    && [ "$body" = "ok" ]; then
    echo "ok - app answers and reaches Postgres (attempt $attempt)"
    if [ "$1" = next-postgres-app ]; then
      "${compose[@]}" exec -T app node -e '
        const env = process.env;
        if ("EPSYLON_OPTIONAL_MISSING" in env || env.EPSYLON_OPTIONAL_PRESENT !== "provided" ||
            !env.DATABASE_URL || env.DIRECT_DATABASE_URL !== env.DATABASE_URL) process.exit(1);'
      echo "ok - missing optional variable absent, supplied value and database alias present"
      "${compose[@]}" exec -T app wget -qO- http://127.0.0.1:3000/ | grep -q "epsylon e2e build=${NEXT_PUBLIC_E2E_BUILD}"
      echo "ok - home page renders the NEXT_PUBLIC_* value passed at build time"
    fi
    exit 0
  fi
  sleep 2
done
echo "app did not answer ok on /api/health" >&2
exit 1
