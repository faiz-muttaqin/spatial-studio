#!/usr/bin/env bash
# Measure the PyTorch-free image against the PyTorch one: size, dependencies, cold start, and whole workflows with
# the container's own peak memory and CPU time. Run it on an otherwise idle machine.
#
# usage: LAB=/path/to/lab envbench.sh OUT.jsonl [TRIALS]
# Needs recon-lab:light, recon-lab:models, the arc_48018367 scene and $LAB/runs/rt/promptda-int8.onnx (run.sh onnx).
set -euo pipefail
: "${LAB:?set LAB to the benchmark data folder}"
export LAB
out=$(realpath -m "$1"); trials=${2:-3}
here=$(cd "$(dirname "$0")" && pwd)
: > "$out"

for image in recon-lab:light recon-lab:models; do
  compressed=$(docker image inspect -f '{{.Size}}' "$image")
  unpacked=$(docker run --rm --network none "$image" sh -c 'du -sxk / 2>/dev/null | cut -f1')
  docker run --rm --network none -w / "$image" python -c '
import importlib.metadata as m, json, sys
names = sorted({d.metadata["Name"].lower() for d in m.distributions()})
print(json.dumps(dict(stage="image", image=sys.argv[1], compressed_mb=round(int(sys.argv[2]) / 1e6), unpacked_mb=round(int(sys.argv[3]) * 1024 / 1e6),
                      distributions=len(names), torch_installed="torch" in names, names=names)))' "$image" "$compressed" "$unpacked" >> "$out"
done

cold() {
  local variant=$1 image=$2 code=$3 t0 t1
  t0=$(date +%s.%N)
  docker run --rm --network none --cpuset-cpus 1-3 -e OMP_NUM_THREADS=3 -e HF_HUB_OFFLINE=1 -v "$LAB":/lab:ro -w / "$image" python -c "$code" >/dev/null 2>&1
  t1=$(date +%s.%N)
  printf '{"stage":"cold-start","variant":"%s","image":"%s","seconds":%s}\n' "$variant" "$image" "$(awk "BEGIN{printf \"%.2f\", $t1 - $t0}")" >> "$out"
}
for _ in $(seq $((trials + 2))); do
  cold onnx-int8 recon-lab:light 'import cv2, open3d, onnxruntime as ort
ort.InferenceSession("/lab/runs/rt/promptda-int8.onnx", providers=["CPUExecutionProvider"])'
  cold torch recon-lab:models 'import sys
sys.path.insert(0, "/lab/refs/PromptDA")
import cv2, open3d, torch
from promptda.promptda import PromptDA
PromptDA(encoder="vits", ckpt_path="/lab/weights/pda-vits/model.ckpt")'
done

s=/lab/scenes/arc_48018367
fill_from() { echo "python /bench/holefill.py $s /tmp/fill --method model --source /tmp/depth --max-hole 4 && python /bench/fuse.py $s /tmp/m.ply --fill /tmp/fill"; }
glb="python /bench/to_glb.py $s /tmp/m.ply /tmp/out.glb --triangles 20000 --texture 1024"
work() {
  local variant=$1 image=$2 trial=$3 cmd=$4
  IMAGE=$image CORES=1-3 THREADS=3 MEM=4g "$here/lab.sh" python /bench/measure.py "/lab/runs/.envbench.jsonl" 600 stage=workflow "variant=$variant" "image=$image" "trial=$trial" -- sh -c "$cmd" >/dev/null
}
rm -f "$LAB/runs/.envbench.jsonl"
for t in $(seq "$trials"); do
  work measured-only    recon-lab:light  "$t" "python /bench/fuse.py $s /tmp/m.ply && $glb"
  work nearest-fill     recon-lab:light  "$t" "python /bench/holefill.py $s /tmp/fill --method nearest --max-hole 4 && python /bench/fuse.py $s /tmp/m.ply --fill /tmp/fill && $glb"
  work promptda-int8    recon-lab:light  "$t" "python /bench/onnx_depth.py $s /tmp/depth /lab/runs/rt/promptda-int8.onnx --threads 3 && $(fill_from) && $glb"
  work promptda-torch   recon-lab:models "$t" "python /bench/models.py promptda $s /tmp/depth --weights /lab/weights/pda-vits --dtype bf16 && $(fill_from) && $glb"
done
cat "$LAB/runs/.envbench.jsonl" >> "$out"
rm -f "$LAB/runs/.envbench.jsonl"
echo "wrote $out"
