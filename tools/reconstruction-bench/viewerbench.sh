#!/usr/bin/env bash
# Measure exported GLBs in the real Spatial Studio viewer, using a disposable instance with its own empty data
# volume. Nothing is read from or written to any other instance.
#
# usage: STUDIO_IMAGE=spatial-studio-editor:<tag> CHROMIUM=/path/to/chrome viewerbench.sh OUT.jsonl GLB...
# Needs Docker, Node, Bun, and the repository's packages installed with packages/core built.
set -euo pipefail
: "${STUDIO_IMAGE:?set STUDIO_IMAGE to a Spatial Studio editor image}"
: "${CHROMIUM:?set CHROMIUM to a Chrome or Chromium binary}"
here=$(cd "$(dirname "$0")" && pwd)
name=recon-bench-studio-$$
token=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
password=$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker volume rm "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker volume create "$name" >/dev/null
docker run -d --name "$name" --memory 1500m --cpuset-cpus "${CORES:-1-3}" --cpu-shares 128 -p 127.0.0.1:4399:3000 \
  -e PASCAL_ADMIN_PASSWORD="$password" -e PASCAL_SCENE_API_TOKEN="$token" -e PASCAL_SCENE_API_RATE_LIMIT=100000 \
  -e PASCAL_DATA_DIR=/data -v "$name":/data "$STUDIO_IMAGE" >/dev/null
for _ in $(seq 60); do
  curl -sf -o /dev/null http://127.0.0.1:4399/login && break
  sleep 1
done
PATH=$PATH:$HOME/.bun/bin STUDIO=http://127.0.0.1:4399 TOKEN=$token PASSWORD=$password node "$here/bench/viewer.mjs" "$@"
