#!/usr/bin/env bash
# Run only on a disposable Linux Docker host with no production access.
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ ${1:-} != --allow-public-builds || $# != 2 || -z ${2:-} ]]; then
  echo 'Usage: bash scripts/benchmark/run.sh --allow-public-builds NEW_OUTPUT_DIRECTORY' >&2
  exit 2
fi
unset DOCKER_HOST DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH BUILDX_BUILDER
test -f dist/cli.js || { echo "Run pnpm build first." >&2; exit 1; }
mkdir -m 700 -- "$2"
out=$(realpath "$2")
work=$(mktemp -d)
export DOCKER_CONFIG="$work/docker"
mkdir "$DOCKER_CONFIG"
name="epsylon-bench-$(basename "$work" | tr '[:upper:]' '[:lower:]' | tr -d .)"
cleanup() {
  # A build can be interrupted between loading the image and the startup check.
  while read -r tag; do
    [[ $tag == "$name-"* ]] || continue
    docker rm -fv "$tag" >/dev/null 2>&1 || true
    docker image rm "$tag" >/dev/null 2>&1 || true
  done < <(docker image ls --format '{{.Repository}}' --filter "reference=$name-*:latest")
  docker buildx rm -f "$name" >/dev/null 2>&1 || true
  docker rm -f "$name-proxy" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP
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
  --buildkitd-flags '--oci-worker-net=host' --bootstrap
node scripts/benchmark/run.mjs "$1" "$work" "$out" "$name" "$proxy"
