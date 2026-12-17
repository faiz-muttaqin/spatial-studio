#!/usr/bin/env bash
# Reproduce the main measurements of docs/spatial-studio/RECONSTRUCTION-BENCHMARK-RESULTS.md.
# Needs the data from fetch.sh and both images from env/Dockerfile (see README.md).
#
# usage: LAB=/path/to/lab run.sh STEP...
#   scenes    normalise the datasets, make the ARCore-like variants and the synthetic rooms
#   promptda  PromptDA-small depth for the three held-out houses, both sensors
#   depth     depth error against the laser: sensor, sensor x1.0174, PromptDA     (needs promptda)
#   mesh      TSDF fusion (3 trials each) and mesh scores, same configurations     (needs promptda)
#   sfm       COLMAP on the desk and two houses, four input modes
#   rooms     Spatial Studio's own room proposal on the synthetic rooms (needs bun and packages installed)
#
# Scores should match the report. Times depend on the machine.
set -euo pipefail
: "${LAB:?set LAB to the folder fetch.sh filled}"
export LAB
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$LAB/runs/meshes" "$LAB/scenes"
lab() { "$here/lab.sh" "$@"; }
models() { IMAGE=recon-lab:models "$here/lab.sh" "$@"; }
tuning=48458489
held="45261179 42898818 48018367"

scenes() {
  local v
  for v in $tuning $held; do
    lab python /bench/adapters.py arkit "/lab/datasets/arkit/$v" "/lab/scenes/ark_$v" --frames 40
    lab python /bench/degrade.py "/lab/scenes/ark_$v" "/lab/scenes/arc_$v"
  done
  lab python /bench/adapters.py tum /lab/datasets/tum/rgbd_dataset_freiburg1_desk /lab/scenes/tum_desk --frames 60
  lab python /bench/synthetic.py /lab/scenes/syn_box --shape box
  lab python /bench/synthetic.py /lab/scenes/syn_lshape --shape lshape --seed 2
  lab python /bench/synthetic.py /lab/scenes/syn_glass --shape box --glass --seed 3
  lab python /bench/synthetic.py /lab/scenes/syn_mirror --shape box --mirror --seed 4
  lab python /bench/synthetic.py /lab/scenes/syn_drift --shape box --drift 0.25 --seed 5
}

promptda() {
  local v k
  for v in $held; do
    for k in ark arc; do
      models python /bench/models.py promptda "/lab/scenes/${k}_$v" "/lab/runs/depth/${k}_${v}__pda" --weights /lab/weights/pda-vits --dtype bf16
    done
  done
}

score() {
  local label=$1
  shift
  printf '%-42s ' "$label"
  lab python /bench/evaluate.py depth "$@"
}

depth() {
  local v s
  for v in $held; do
    s=ark_$v
    score "$s sensor" "/lab/scenes/$s" sensor
    score "$s sensor x1.0174" "/lab/scenes/$s" sensor --depth-scale 1.0174
    score "$s promptda" "/lab/scenes/$s" "/lab/runs/depth/${s}__pda"
    s=arc_$v
    score "$s sensor" "/lab/scenes/$s" sensor
    score "$s promptda, sensor pixels only" "/lab/scenes/$s" "/lab/runs/depth/${s}__pda" --on-sensor
    score "$s promptda, all pixels" "/lab/scenes/$s" "/lab/runs/depth/${s}__pda"
  done
}

mesh() {
  local v
  for v in $held; do
    lab python /bench/grid.py /lab/runs/mesh.jsonl "/lab/scenes/ark_$v" \
      sensor "--depth sensor" scaled "--depth-scale 1.0174" promptda "--depth /lab/runs/depth/ark_${v}__pda" reference "--depth gt" --trials 3
    lab python /bench/grid.py /lab/runs/mesh.jsonl "/lab/scenes/arc_$v" \
      sensor "--depth sensor" promptda "--depth /lab/runs/depth/arc_${v}__pda" reference "--depth gt" --trials 3
  done
}

sfm() {
  local s mode out
  for s in tum_desk ark_48018367 ark_45261179; do
    for mode in "rgb" "rgb,k" "rgb,k --global-mapper" "rgb,k,pose"; do
      out=$(echo "$mode" | tr -d ' -' | tr ',' '_')
      # shellcheck disable=SC2086
      lab python /bench/sfm.py "/lab/scenes/$s" "/lab/runs/sfm/${s}__$out" --inputs $mode
      lab python /bench/poses.py "/lab/scenes/$s" "/lab/runs/sfm/${s}__$out/poses.json"
    done
  done
}

rooms() {
  local s
  for s in syn_box syn_lshape syn_glass syn_mirror syn_drift; do
    lab python /bench/to_bundle.py "/lab/scenes/$s" "/lab/runs/bundles/$s"
    printf '%-12s ' "$s"
    bun "$here/bench/baseline.ts" "$LAB/runs/bundles/$s"
  done
}

[ $# -gt 0 ] || { sed -n '2,14p' "$0"; exit 1; }
for step in "$@"; do "$step"; done
