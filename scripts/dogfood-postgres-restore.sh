#!/usr/bin/env bash
# Rehearse the generated dump, restore and row comparison on two isolated Postgres 18 servers.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
containers=()
cleanup() {
  for id in "${containers[@]}"; do docker rm -fv "$id" >/dev/null || true; done
  rm -rf "$work"
}
trap cleanup EXIT

cp -R "$root/test/fixtures/next-prisma"/{package.json,package-lock.json,prisma} "$work/"
node "$root/dist/cli.js" init --cwd "$work"
sed -i '/^  postgres:$/a\    major: 18' "$work/epsylon.yaml"
node "$root/dist/cli.js" plan --cwd "$work"
grep -q 'image: postgres:18-alpine' "$work/.epsylon/docker-compose.local.yml"
counts="$(sed -n 's/^COUNT_ROWS="\(.*\)"$/\1/p' "$work/.epsylon/MIGRATION.md")"
test -n "$counts"

for role in source target; do
  id="$(docker run --network none -d -e POSTGRES_HOST_AUTH_METHOD=trust \
    -e POSTGRES_USER=epsylon -e POSTGRES_DB=epsylon "${POSTGRES_IMAGE:-postgres:18-alpine}")"
  containers+=("$id")
  for _ in {1..60}; do
    if docker exec "$id" pg_isready -h 127.0.0.1 -U epsylon >/dev/null; then break; fi
    sleep 1
  done
  version="$(docker exec "$id" psql -U epsylon -Atc 'SHOW server_version')"
  [[ "$version" = 18.* ]]
  echo "$role Postgres $version"
done

src="${containers[0]}"
dst="${containers[1]}"
docker exec -i "$src" psql -U epsylon -v ON_ERROR_STOP=1 <<'SQL'
CREATE TABLE projects (id integer PRIMARY KEY);
CREATE TABLE tasks (id integer PRIMARY KEY, project integer REFERENCES projects);
INSERT INTO projects SELECT generate_series(1, 42);
INSERT INTO tasks SELECT i, 1 + i % 42 FROM generate_series(1, 420) AS i;
SQL
docker exec "$src" psql -U epsylon -Atc "$counts" > "$work/source"
docker exec "$src" pg_dump -U epsylon --format=custom --no-owner --no-privileges epsylon \
  | docker exec -i "$dst" pg_restore -U epsylon -d epsylon --clean --if-exists \
      --no-owner --no-privileges --exit-on-error
docker exec "$dst" psql -U epsylon -Atc "$counts" > "$work/target"
printf 'public.projects 42\npublic.tasks 420\n' > "$work/expected"
diff -u "$work/expected" "$work/source"
diff -u "$work/source" "$work/target"
cat "$work/target"
