#!/usr/bin/env bash
# Build each generated stack and query Postgres from the standalone runner.
# Needs Docker with the Compose plugin and a built dist/.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cli="$root/dist/cli.js"
[ -f "$cli" ] || { echo "dist/cli.js is missing: run pnpm build first" >&2; exit 1; }

if [ "$#" -eq 0 ]; then
  for app in next-postgres-app prisma-npm prisma-pnpm pnpm-turbo pnpm-turbo-dokploy no-postgres; do
    bash "$0" "$app"
  done
  exit 0
fi

echo "--- $1 ---"
work="$(mktemp -d)"
project="epsylon-e2e-$1-$$-$RANDOM"
app_dir="$work"
if [[ "$1" = pnpm-turbo* ]]; then
  app_dir="$work/apps/web"
fi
# Match each host's Compose project directory (ADR-0012).
target=coolify
project_dir=(--project-directory "$work")
if [ "$1" = pnpm-turbo-dokploy ]; then
  target=dokploy
  project_dir=()
fi
compose=(docker compose --project-name "$project" "${project_dir[@]}" -f "$app_dir/.epsylon/docker-compose.yml" -f "$app_dir/.epsylon/docker-compose.local.yml")

migrate=(docker compose --project-name "$project-migrations" "${project_dir[@]}" -f "$app_dir/.epsylon/docker-compose.migrate.yml" -f "$work/network.yml")

cleanup() {
  status=$?
  if [ "$status" -ne 0 ] && [ -f "$app_dir/.epsylon/docker-compose.local.yml" ]; then
    echo "--- compose logs ---"
    "${compose[@]}" logs --no-color || true
  fi
  if [ -f "$work/network.yml" ]; then
    docker image rm "$project-builder" >/dev/null 2>&1 || true
    "${migrate[@]}" down --rmi local --remove-orphans >/dev/null 2>&1 || true
  fi
  if [ -f "$app_dir/.epsylon/docker-compose.local.yml" ]; then
    "${compose[@]}" down --volumes --rmi local --remove-orphans >/dev/null 2>&1 || true
  fi
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

case "$1" in
  pnpm-turbo|pnpm-turbo-dokploy) cp -R "$root/test/e2e/pnpm-turbo/." "$work" ;;
  no-postgres)
    fixture="$root/test/e2e/next-postgres-app"
    mkdir "$work/app"
    cp "$fixture"/{package.json,pnpm-lock.yaml,next.config.mjs} "$work"
    cp "$fixture"/app/{page,layout}.jsx "$work/app/"
    sed -i '/"pg":/d' "$work/package.json"
    sed -i '/^      pg:$/,+2d' "$work/pnpm-lock.yaml"
    echo 'if (process.env.UNDECLARED_TEST) throw Error("dotenv leaked")' >> "$work/next.config.mjs"
    echo 'UNDECLARED_TEST=blocked' > "$work/.env.local"
    ;;
  next-postgres-app) cp -R "$root/test/e2e/next-postgres-app/." "$work" ;;
  prisma-npm|prisma-pnpm)
    fixture="$root/test/fixtures/next-prisma"
    cp -R "$fixture"/{app,prisma,.env.example,package.json,next.config.mjs} "$work"
    if [ "$1" = prisma-npm ]; then
      cp "$fixture/package-lock.json" "$work"
      sed -i 's/"postinstall": "prisma generate"/"postinstall": "prisma migrate deploy \&\& prisma generate"/' "$work/package.json"
      mkdir -p "$work/prisma/migrations/001"
      echo 'CREATE TABLE example (id INTEGER PRIMARY KEY);' > "$work/prisma/migrations/001/migration.sql"
      echo 'if (!process.env.E2E_BUILD_TOKEN) throw Error("missing build secret")' >> "$work/next.config.mjs"
      echo 'E2E_BUILD_TOKEN=' >> "$work/.env.example"
    else
      cp "$fixture/pnpm-lock.yaml" "$work"
    fi
    ;;
  *) echo "Unknown app: $1" >&2; exit 1 ;;
esac
# Prove the reviewed standalone edit builds a runnable image in both layouts.
if [[ "$1" = next-postgres-app || "$1" = pnpm-turbo ]]; then
  sed -i '/^  output:/d; /^  outputFileTracingRoot:/d; /^import { resolve }/d' "$app_dir/next.config.mjs"
  preview="$(node "$cli" fix --cwd "$app_dir" --json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).data.previewId')"
  node "$cli" fix --cwd "$app_dir" --apply "$preview"
  if [ "$1" = next-postgres-app ]; then
    # Simulate the original static candidate, then restore the manually reviewed boundary.
    page=app/review/page.jsx
    sed -i '/await connection();/d' "$work/$page"
    route_phase() {
      node "$cli" "$1" --cwd "$work" --json | node -p 'JSON.parse(require("fs").readFileSync(0)).data.databaseAccess.find(r => r.route === "/review" && r.kind === "query").phase'
    }
    test "$(route_phase fix)" = prerender
    cp "$root/test/e2e/next-postgres-app/$page" "$work/$page"
    test "$(route_phase doctor)" = runtime
    node "$cli" doctor --cwd "$work" --json | node -e '
      const inputs = JSON.parse(require("fs").readFileSync(0)).data.environmentInputs;
      const secret = inputs.find(input => input.name === "CONTROL_SECRET");
      if (secret?.phase !== "runtime-only" || secret.requirement !== "required" ||
          secret.delivery !== "private-runtime") process.exit(1);'
    mkdir -p "$app_dir/public"
    echo "wrapped app asset" > "$app_dir/public/wrapped.txt"
  fi
fi
node "$cli" init --cwd "$app_dir" --target "$target"
if [ "$1" = prisma-npm ]; then
  sed -i '/name: E2E_BUILD_TOKEN/a\      build: true' "$work/epsylon.yaml"
  if node "$cli" plan --cwd "$work" --json >/dev/null; then
    echo "Expected the install hook to block planning" >&2
    exit 1
  fi
  preview="$(node "$cli" fix --migrations --cwd "$work" --json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).data.previewId')"
  node "$cli" fix --migrations --cwd "$work" --apply "$preview"
  grep -q '"postinstall": "prisma generate"' "$work/package.json"
  export E2E_BUILD_TOKEN="$(node -p 'crypto.randomUUID()')"
fi
node "$cli" plan --cwd "$app_dir"

# Keep the entire container, volume and network inventory, including unrelated
# projects. Docker's base image and layer cache may grow on a cold machine.
inventory() {
  docker container ls -aq --no-trunc | sort
  docker network ls -q --no-trunc | sort
  docker volume ls -q | sort
  docker image ls --format '{{.Repository}}:{{.Tag}}' | sed -n '/^epsylon-.*:\(runner\|migrator\)$/p' | sort
}

local_check() {
  local expected="$1" before result rc=0
  shift
  before="$(inventory)"
  result="$(env -u DATABASE_URL -u POSTGRES_PASSWORD -u DIRECT_DATABASE_URL node "$cli" build --cwd "$app_dir" --json "$@")" || rc=$?
  if [ "$expected" = retained ] && [ "$rc" = 0 ]; then
    local tag
    tag="$(node -p 'JSON.parse(require("fs").readFileSync(0)).data.image.tag' <<<"$result")"
    [[ "$tag" =~ ^epsylon-[a-f0-9-]+:runner$ ]]
    history="$(docker history --no-trunc "$tag" && docker image inspect "$tag")"
    docker image rm "$tag" >/dev/null
    [[ "$history$result" != *"$E2E_BUILD_TOKEN"* ]]
  fi
  test "$before" = "$(inventory)" || { echo "Docker inventory changed" >&2; exit 1; }
  node -e '
    const [expected, rc] = process.argv.slice(1);
    const {status, data, errors} = JSON.parse(require("fs").readFileSync(0));
    const ok = expected === "success" || expected === "retained";
    if (data.cleanupFailures.length || (ok
      ? rc !== "0" || status !== "success" || (expected === "success" && data.probe?.status !== 200)
      : rc !== "1" || errors[0]?.code !== expected)) {
      console.error("Unexpected local result", status, data.stage, errors.map(e=>e.code));
      process.exit(1);
    }' "$expected" "$rc" <<<"$result"
  echo "ok - local build $expected, Docker inventory unchanged"
}

if [ "$1" = no-postgres ]; then
  grep -q 'detected: false' "$app_dir/epsylon.yaml"
  local_check success --smoke
  local_check PROBE_FAILED --smoke --probe-path /missing --expect-status 200
  exit 0
fi
if [ "$1" = prisma-npm ]; then
  local_check retained
  local_check success --smoke --probe-path /api/health
fi
if [ "$1" = pnpm-turbo-dokploy ]; then
  local_check success --smoke --probe-path /api/health --expect-status 200
fi

# Throwaway values for this run only. The generated files contain names, not values.
POSTGRES_PASSWORD="$(node -e 'console.log(require("node:crypto").randomBytes(16).toString("hex"))')"
export POSTGRES_PASSWORD
export DATABASE_URL="postgres://epsylon:${POSTGRES_PASSWORD}@postgres:5432/epsylon"
# Inlined by next build into the prerendered home page: proves the Compose build argument (#91).
export NEXT_PUBLIC_E2E_BUILD="e2e-$$-${RANDOM}"
unset EPSYLON_OPTIONAL_MISSING DIRECT_DATABASE_URL
export EPSYLON_OPTIONAL_PRESENT=provided
if [ "$1" = next-postgres-app ]; then
  # Only the dependency install may use the network. The render step has no database.
  sed -i 's/^RUN pnpm run build$/RUN --network=none pnpm run build/' "$work/.epsylon/Dockerfile"
  grep -q '^RUN --network=none pnpm run build$' "$work/.epsylon/Dockerfile"
  if grep -Eq 'CONTROL_SECRET|DATABASE_URL' "$work/.epsylon/Dockerfile"; then exit 1; fi
  export CONTROL_SECRET="$(node -p 'crypto.randomUUID()')"
fi

if [ "$1" = prisma-npm ]; then
  printf 'networks:\n  default:\n    external: true\n    name: %s_default\n' "$project" > "$work/network.yml"
  export EPSYLON_BUILD_ID="$(node -p 'crypto.randomUUID()')"
  "${compose[@]}" up --detach --wait postgres
  EPSYLON_MIGRATION_RUN=first "${migrate[@]}" up --build --detach
fi

# --project-directory and -f as in the generated MIGRATION.md, so the runbook command is what gets tested.
"${compose[@]}" up --build --detach --wait --wait-timeout 300

# The app port is exposed on the Compose network only, so probe from inside.
for attempt in $(seq 1 30); do
  if body="$("${compose[@]}" exec -T app wget -qO- http://127.0.0.1:3000/api/health 2>/dev/null)" \
    && [ "$body" = "ok" ]; then
    echo "ok - app answers and reaches Postgres (attempt $attempt)"
    if [[ "$1" = pnpm-turbo* ]]; then
      "${compose[@]}" exec -T app wget -qO- http://127.0.0.1:3000/workspace.txt | grep -q "workspace asset"
      echo "ok - standalone workspace app uses the shared build and serves public files"
    fi
    if [ "$1" = next-postgres-app ]; then
      "${compose[@]}" exec -T app wget -qO- http://127.0.0.1:3000/wrapped.txt | grep -q "wrapped app asset"
      echo "ok - reviewed BotID configuration serves the public asset"
      "${compose[@]}" exec -T postgres psql -v ON_ERROR_STOP=1 -U epsylon -c 'CREATE TABLE reviewed_items (id INT)'
      for total in 1 2; do
        "${compose[@]}" exec -T postgres psql -U epsylon -c "INSERT INTO reviewed_items VALUES ($total)"
        "${compose[@]}" exec -T app wget -qO- http://127.0.0.1:3000/review | grep -q "reviewed items=$total"
      done
      echo "ok - offline build, reviewed page reads changing Postgres rows at request time"
      image="$(docker inspect --format '{{.Image}}' "$("${compose[@]}" ps -q app)")"
      # Run the same image twice without networking, changing only a runtime secret.
      for expected in 503 200; do
        pass=()
        if [ "$expected" = 200 ]; then pass=(-e CONTROL_SECRET); fi
        docker run --rm --network none "${pass[@]}" "$image" node -e '
          const server = require("node:child_process").spawn("node", ["server.js"], {stdio:"ignore"});
          (async () => {
            try {
              for(let i=0;i<60;i++){
                const res = await fetch("http://127.0.0.1:3000/api/control",{signal:AbortSignal.timeout(2000)}).catch(()=>null);
                if (res) { process.exitCode = res.status === Number(process.argv[1]) ? 0 : 1; return; }
                await new Promise(resolve=>setTimeout(resolve,200));
              }
              process.exitCode = 1;
            } finally { server.kill(); }
          })();' "$expected"
      done
      echo "ok - same offline runner returns 503 without the secret and 200 with it"
      "${compose[@]}" exec -T app node -e '
        const env = process.env;
        if ("EPSYLON_OPTIONAL_MISSING" in env || env.EPSYLON_OPTIONAL_PRESENT !== "provided" ||
            !env.DATABASE_URL || env.DIRECT_DATABASE_URL !== env.DATABASE_URL) process.exit(1);'
      echo "ok - missing optional variable absent, supplied value and database alias present"
      "${compose[@]}" exec -T app wget -qO- http://127.0.0.1:3000/ | grep -q "epsylon e2e build=${NEXT_PUBLIC_E2E_BUILD}"
      echo "ok - home page renders the NEXT_PUBLIC_* value passed at build time"
    fi
    if [ "$1" = prisma-npm ]; then
      app="$("${compose[@]}" ps -q app)"
      image="$(docker inspect --format '{{.Image}}' "$app")"
      # The final stage alone would hide a leak in an intermediate ARG or ENV.
      docker build --target builder --secret id=E2E_BUILD_TOKEN,env=E2E_BUILD_TOKEN \
        --build-arg EPSYLON_BUILD_ID -t "$project-builder" -f "$app_dir/.epsylon/Dockerfile" "$work"
      for stage in "$image" "$project-builder"; do
        history="$(docker history --no-trunc "$stage" && docker image inspect "$stage")"
        [[ "$history" != *"$E2E_BUILD_TOKEN"* ]]
      done
      mkdir "$work/prisma/migrations/002"
      echo 'ALTER TABLE example ADD COLUMN updated BOOLEAN;' > "$work/prisma/migrations/002/migration.sql"
      EPSYLON_MIGRATION_RUN=second "${migrate[@]}" up --build --detach
      "${compose[@]}" exec -T postgres psql -U epsylon -c 'SELECT updated FROM example'
      mkdir "$work/prisma/migrations/003"
      echo 'SELECT 1 / 0;' > "$work/prisma/migrations/003/migration.sql"
      local_check MIGRATION_FAILED --smoke --probe-path /api/health
      if EPSYLON_MIGRATION_RUN=broken "${migrate[@]}" up --build --detach; then
        echo "Expected migration failure" >&2
        exit 1
      fi
      test "$app" = "$("${compose[@]}" ps -q app)"
      "${compose[@]}" exec -T app wget -qO- http://127.0.0.1:3000/api/health | grep -q ok
      echo "ok - build secret absent from history, migration applied twice, failed update kept the app live"
    fi
    exit 0
  fi
  sleep 2
done
echo "app did not answer ok on /api/health" >&2
exit 1
