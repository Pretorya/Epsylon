#!/usr/bin/env bash
# Run only on a disposable Linux Docker host with no production access.
set -euo pipefail
cd "$(dirname "$0")/../.."
usage() {
  echo 'Usage: bash scripts/benchmark/run.sh --allow-public-builds NEW_OUTPUT_DIRECTORY [--automatic [owner/repo] | --assisted [owner/repo] | --fixes [owner/repo] | --conditional | --postgres [owner/repo] | --comparison REVIEWED_IXARTZ_LOCK | --matrix REVIEWED_IXARTZ_LOCK [owner/repo] | --artifacts | --artifact-builds]' >&2
  exit 2
}
[[ ${1:-} == --allow-public-builds && -n ${2:-} ]] || usage
case ${3:-} in
  "") [[ $# -eq 2 ]] || usage ;;
  --conditional|--artifacts|--artifact-builds) [[ $# -eq 3 ]] || usage ;;
  --fixes|--assisted|--automatic) [[ $# -le 4 ]] || usage ;;
  --matrix) [[ $# -ge 4 && $# -le 5 && -f ${4:-} ]] || usage ;;
  --comparison) [[ $# -eq 4 && -f ${4:-} ]] || usage ;;
  --postgres)
    [[ $# -le 4 ]] || usage
    if [[ ( -z ${4:-} || ${4:-} == ixartz/Next-js-Boilerplate ) && ! -f ${EPSYLON_IXARTZ_LOCK:-} ]]; then
      echo 'Set EPSYLON_IXARTZ_LOCK to the reviewed lock described in docs/spikes/postgres-0.9.md.' >&2
      exit 2
    fi
    ;;
  --controls)
    [[ $# -ge 4 && $# -le 5 && -f ${4:-} ]] || {
      echo 'Expected --controls REVIEWED_IXARTZ_LOCK [owner/repo]' >&2
      exit 2
    }
    ;;
  *) usage ;;
esac
unset DOCKER_HOST DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH BUILDX_BUILDER
test -f dist/cli.js || { echo "Run pnpm build first." >&2; exit 1; }
mkdir -m 700 -- "$2"
out=$(realpath "$2")
work=$(mktemp -d)
export DOCKER_CONFIG="$work/docker"
mkdir "$DOCKER_CONFIG"
name="epsylon-bench-$(basename "$work" | tr '[:upper:]' '[:lower:]' | tr -d .)"
cleanup() {
  # Automatic builds use CLI-generated tags. Retry disposal after interruption.
  if [[ -f $work/automatic-tags ]]; then
    while read -r tag; do
      [[ $tag =~ ^epsylon-[a-f0-9-]+:runner$ ]] || continue
      timeout 30 docker image rm "$tag" >/dev/null 2>&1 || true
    done < "$work/automatic-tags"
  fi
  # Retry cleanup even if a signal interrupted a database probe or a build.
  while read -r container; do
    [[ $container == "$name-"* ]] || continue
    timeout 20 docker rm -fv "$container" >/dev/null 2>&1 || true
  done < <(timeout 15 docker ps -a --format '{{.Names}}' --filter "name=^/$name-")
  while read -r tag; do
    [[ $tag == "$name-"* ]] || continue
    timeout 30 docker image rm "$tag" >/dev/null 2>&1 || true
  done < <(timeout 15 docker image ls --format '{{.Repository}}' --filter "reference=$name-*:latest")
  timeout 60 docker buildx rm -f "$name" >/dev/null 2>&1 || true
  while read -r network; do
    [[ $network == "$name" || $network == "$name-"*-net ]] || continue
    timeout 20 docker network rm "$network" >/dev/null 2>&1 || true
  done < <(timeout 15 docker network ls --format '{{.Name}}' --filter "name=^$name")
  # A successful run must leave no sample resources, including BuildKit state.
  local remaining
  remaining=$(timeout 15 docker ps -aq --filter "name=$name" &&
              timeout 15 docker volume ls -q --filter "name=$name" &&
              timeout 15 docker image ls -q --filter "reference=$name-*:latest" &&
              timeout 15 docker network ls -q --filter "name=$name") || remaining=unknown
  if [[ -f $work/automatic-tags ]]; then
    local images
    images=$(timeout 15 docker image ls --format '{{.Repository}}:{{.Tag}}') || remaining=unknown
    if grep -Fxf "$work/automatic-tags" <<< "$images" >/dev/null; then remaining=images; fi
  fi
  rm -rf -- "$work"
  if [[ -n $remaining ]]; then
    echo "Could not verify cleanup for $name" >&2
    exit 1
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP
if [[ ${3:-} == --postgres || ${3:-} == --conditional ]]; then
  pg_image=$(node --input-type=module -e 'import {postgresImage} from "./scripts/benchmark/postgres.mjs"; console.log(postgresImage)')
  docker image inspect "$pg_image" >/dev/null 2>&1 || timeout 180 docker pull "$pg_image"
fi
docker network create --internal "$name" >/dev/null
node_image=mirror.gcr.io/library/node:24-alpine
docker create --name "$name-proxy" --network "$name" --cap-drop ALL --read-only \
  --user node --memory 256m "$node_image" node --input-type=module -e "$(cat scripts/benchmark/proxy.mjs)" "$name-proxy" >/dev/null
docker network connect bridge "$name-proxy"
docker start "$name-proxy" >/dev/null
proxy_ip=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$name\").IPAddress}}" "$name-proxy")
proxy=http://$proxy_ip:3128
docker buildx create --name "$name" --driver docker-container \
  --driver-opt image=mirror.gcr.io/moby/buildkit:buildx-stable-1 \
  --driver-opt network="$name" --driver-opt memory=14g \
  --driver-opt "env.HTTPS_PROXY=$proxy" --driver-opt "env.HTTP_PROXY=$proxy" \
  --buildkitd-flags '--oci-worker-net=host --oci-worker-gc-keepstorage=2000,5000,10000' --bootstrap
# A private caller umask must not make public assets unreadable by the image user.
# Both source and output directories are already private (0700).
umask 022
node scripts/benchmark/run.mjs "$1" "$work" "$out" "$name" "$proxy" "${@:3}"
