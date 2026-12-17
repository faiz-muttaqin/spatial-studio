#!/usr/bin/env bash
# Complete workflows at 30, 60, 120 and 300 keyframes on the three held-out homes. Times come from the
# PyTorch-free image; scores are of the exported GLB against the laser reference. Run on an idle machine.
#
# usage: LAB=/path/to/lab e2ebench.sh OUT.jsonl
set -euo pipefail
: "${LAB:?set LAB to the benchmark data folder}"
export LAB
out=$(realpath -m "$1")
here=$(cd "$(dirname "$0")" && pwd)
: > "$out"
mkdir -p "$LAB/runs/e2e" "$LAB/scenes/e2e"
quiet() { while pgrep -f "buildx build.*spatial-studio/Dockerfile" >/dev/null; do sleep 5; done; }
workflow() {
  case $1 in
    ipad)            echo "ipad   --depth-scale 1.0174" ;;
    arcore)          echo "arcore" ;;
    arcore+nearest)  echo "arcore --fill nearest" ;;
    arcore+promptda) echo "arcore --fill promptda --model /lab/runs/rt/promptda-int8.onnx" ;;
  esac
}
for home in 45261179 42898818 48018367; do
  MEM=4g "$here/lab.sh" python /bench/e2e_scans.py prepare "$home" >/dev/null
  for n in 30 60 120 300; do
    for name in ipad arcore arcore+nearest arcore+promptda; do
      read -r source args <<<"$(workflow "$name")"
      glb=/lab/runs/e2e/$name-$home-$n.glb
      rec=$LAB/runs/e2e/.record.jsonl; rm -f "$rec" "${glb/\/lab/$LAB}"
      quiet
      # shellcheck disable=SC2086
      IMAGE=recon-lab:light CORES=1-3 THREADS=3 MEM=6g "$here/lab.sh" python /bench/measure.py /lab/runs/e2e/.record.jsonl 1500 \
        stage=e2e "home=$home" "keyframes=$n" "workflow=$name" -- python /bench/pipeline.py "/lab/scenes/e2e/$source-$home-$n" "$glb" $args >/dev/null
      scores=null
      if [ -s "${glb/\/lab/$LAB}" ]; then
        scores=$(MEM=4g "$here/lab.sh" python /bench/e2e_scans.py score "$home" "$glb" 2>/dev/null | tail -1) || scores=null
      fi
      python3 -c 'import json,sys; r=json.loads(open(sys.argv[1]).read()); r["quality"]=json.loads(sys.argv[2] or "null"); print(json.dumps(r))' "$rec" "${scores:-null}" >> "$out"
      echo "$home $n $name done"
    done
  done
done
echo "wrote $out"
