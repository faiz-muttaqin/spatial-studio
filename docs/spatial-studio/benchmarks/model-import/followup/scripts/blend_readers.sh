#!/bin/sh
# Try Assimp's BLEND importer on every mounted fixture. Runs inside spatial-import-followup:assimp
# with /orig and /in mounted read-only. One JSON object per file.
for f in /orig/*.blend /in/*.blend; do
  name=$(basename "$f")
  rm -f /tmp/out.glb
  log=$(timeout 60 assimp export "$f" /tmp/out.glb -fglb2 2>&1)
  code=$?
  bytes=0
  [ -s /tmp/out.glb ] && bytes=$(stat -c %s /tmp/out.glb)
  msg=$(printf '%s' "$log" | grep -i -E 'error|fail|unsupported|exception' | head -2 | tr '\n"\\' ' ..' | cut -c1-220)
  printf '{"tool":"assimp 5.4.3","file":"%s","exit":%s,"output_bytes":%s,"message":"%s"}\n' "$name" "$code" "$bytes" "$msg"
done
