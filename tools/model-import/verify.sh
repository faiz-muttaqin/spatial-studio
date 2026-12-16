#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
python3 - <<'PY'
import ast
from pathlib import Path
for name in ('blender_compare.py', 'test_blender_compare.py'):
    path = Path('tools/model-import') / name
    ast.parse(path.read_text(), filename=str(path))
print('Python syntax OK')
PY
if [ -n "${BLENDER_IMPORT_IMAGE:-}" ]; then
  docker run --rm --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --pids-limit 128 --memory 2g --cpus 2 \
    --user 65534:65534 --tmpfs /tmp:rw,noexec,nosuid,size=256m -e HOME=/tmp \
    -v "$PWD/tools/model-import:/tools:ro" "$BLENDER_IMPORT_IMAGE" \
    python3 /tools/test_blender_compare.py
elif command -v blender >/dev/null 2>&1; then
  python3 tools/model-import/test_blender_compare.py
else
  echo 'Install Blender or set BLENDER_IMPORT_IMAGE to an image with Blender and Python.' >&2
  exit 1
fi
