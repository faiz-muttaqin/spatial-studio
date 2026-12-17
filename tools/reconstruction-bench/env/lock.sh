#!/usr/bin/env bash
# Regenerate the hashed lockfiles. Versions come from freeze.txt, the package set the results were measured with.
# Every image installs its lockfile with --no-deps --require-hashes, so nothing is resolved at build time.
# usage: env/lock.sh        (needs uv)
set -euo pipefail
cd "$(dirname "$0")"
common=(--no-deps --generate-hashes --python-version 3.12 --python-platform x86_64-manylinux_2_39 --custom-compile-command env/lock.sh --quiet)
pick() {
  local p
  for p in "$@"; do grep -iE "^$p==" freeze.txt || { echo "not in freeze.txt: $p" >&2; return 1; }; done
}
light=(numpy open3d-cpu opencv-python-headless xatlas fast-simplification onnxruntime flatbuffers packaging protobuf)
pick "${light[@]}" | uv pip compile - "${common[@]}" -o light.lock
pick numpy open3d-cpu opencv-python-headless xatlas fast-simplification trimesh scipy pycolmap | uv pip compile - "${common[@]}" -o geometry.lock
uv pip compile freeze.txt "${common[@]}" --extra-index-url https://download.pytorch.org/whl/cpu --index-strategy unsafe-best-match -o models.lock
