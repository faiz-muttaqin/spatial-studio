#!/usr/bin/env bash
# Bake a real room and a rendered object at 512, 1024, 2048 and 4096 px: time and peak memory in the PyTorch-free
# image (3 runs each), file size, and PSNR/SSIM against photos left out of the bake. Run on an idle machine,
# after e2ebench.sh has prepared its scans.
#
# usage: LAB=/path/to/lab texturebench.sh OUT.jsonl
set -euo pipefail
: "${LAB:?set LAB to the benchmark data folder}"
export LAB
out=$(realpath -m "$1")
here=$(cd "$(dirname "$0")" && pwd)
: > "$out"
MEM=4g "$here/lab.sh" python /bench/texture_study.py prepare /lab/runs/texture >/dev/null
for subject in room object; do
  dir=/lab/runs/texture/$subject
  for size in 512 1024 2048 4096; do
    for trial in 1 2 3; do
      rec=$LAB/runs/texture/.record.jsonl; rm -f "$rec"
      IMAGE=recon-lab:light CORES=1-3 THREADS=3 MEM=8g "$here/lab.sh" python /bench/measure.py /lab/runs/texture/.record.jsonl 900 \
        stage=texture "subject=$subject" "size=$size" "trial=$trial" -- \
        python /bench/to_glb.py "$dir/scene" "$dir/mesh.ply" "$dir/$size.glb" --triangles 20000 --texture "$size" --holdout 5 >/dev/null
      scores=null
      if [ "$trial" = 1 ]; then
        scores=$(MEM=4g "$here/lab.sh" python /bench/texture_study.py score "$dir/$size.glb" "$dir/scene" 5 2>/dev/null | tail -1) || scores=null
      fi
      python3 -c 'import json,sys; r=json.loads(open(sys.argv[1]).read()); q=json.loads(sys.argv[2] or "null"); r.update({"quality": q} if q else {}); print(json.dumps(r))' "$rec" "${scores:-null}" >> "$out"
    done
    echo "$subject $size done"
  done
done
echo "wrote $out"
