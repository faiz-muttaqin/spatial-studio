#!/usr/bin/env bash
# One step per table in docs/spatial-studio/RECONSTRUCTION-BENCHMARK-RESULTS.md. Each step writes its raw
# results to $LAB/results/; README.md says which step produces which table and what it needs.
#
# usage: LAB=/path/to/lab run.sh STEP...
#
#   build      the three images: recon-lab:base, recon-lab:models, recon-lab:light
#   test       self-test and unit tests                                                    base
#   core       capture reader against packages/core                                        base, bun
#
#   scenes     normalised datasets, ARCore-like variants, synthetic rooms                  base
#   promptda   PromptDA depth: four homes ARCore-like, three homes iPad, 504 and 756 px    scenes, models
#   onnx       export PromptDA to ONNX, FP32 and INT8                                      models
#
#   depth      depth error against the laser                                               promptda
#   mesh       fused mesh scores, three timed runs per configuration                       promptda
#   holefill   hole-filling methods, tuning home and held-out homes                        promptda
#   int8       ONNX INT8 against PyTorch BF16 on the held-out homes                        promptda, onnx, light
#   sweeps     keyframes, voxel size, simplification, glass and mirror                     scenes
#   poses      COLMAP input modes, ICP refinement                                          scenes
#   rooms      room proposal on 48 synthetic scans, three kinds of evidence                base, bun
#   objects    six scanned objects, three reconstruction settings                          base
#   screening  every PyTorch depth engine on the tuning home                               scenes, models
#   runtimes   PromptDA on PyTorch, ONNX Runtime and OpenVINO, one core                    onnx
#
#   env        PyTorch-free image against the PyTorch one                                  idle machine
#   e2e        30, 60, 120 and 300 keyframes, four workflows, three homes                  idle machine, onnx, light
#   jobs       isolation, concurrency and cancellation (PROBE_URL adds a latency check)                             scenes, onnx, light
#   texture    atlas resolution                                                            idle machine, e2e
#   viewer     the baked GLBs in Spatial Studio                                            texture, STUDIO_IMAGE, CHROMIUM
#
# Scores should match the report. Times depend on the machine.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
[ $# -gt 0 ] || { sed -n '2,/^set /p' "$0" | sed '$d'; exit 1; }
: "${LAB:?set LAB to the folder fetch.sh filled}"
export LAB
mkdir -p "$LAB/runs/depth" "$LAB/runs/rt" "$LAB/scenes" "$LAB/results"
lab() { "$here/lab.sh" "$@"; }
models() { IMAGE=recon-lab:models "$here/lab.sh" "$@"; }
light() { IMAGE=recon-lab:light "$here/lab.sh" "$@"; }
tuning=48458489
held="45261179 42898818 48018367"

build() {
  docker build --target geometry -t recon-lab:base "$here/env"
  docker build --target models -t recon-lab:models "$here/env"
  docker build -f "$here/env/light.Dockerfile" -t recon-lab:light "$here/env"
}

test() {
  lab python /bench/selftest.py
  lab python -m unittest discover -s /bench/tests -t /bench/tests -v
}

core() { bun "$here/bench/tests/check-against-core.ts"; }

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

pda() {
  local scene=$1 out=$2
  shift 2
  models python /bench/models.py promptda "/lab/scenes/$scene" "/lab/runs/depth/$out" --dtype bf16 "$@"
}

promptda() {
  local v
  pda "arc_$tuning" "arc_${tuning}__pda" --weights /lab/weights/pda-vits
  for v in $held; do
    pda "arc_$v" "arc_${v}__pda" --weights /lab/weights/pda-vits
    pda "ark_$v" "ark_${v}__pda" --weights /lab/weights/pda-vits
    pda "ark_$v" "ark_${v}__pda756" --weights /lab/weights/pda-vits --size 756
    pda "ark_$v" "ark_${v}__pdat" --weights /lab/weights/pda-vits-transparent
  done
}

onnx() { models python /bench/runtimes.py /lab/scenes/ark_$tuning /lab/weights/pda-vits /lab/runs/rt export; }

score() {
  local out=$1 scene=$2 label=$3
  shift 3
  lab python /bench/evaluate.py depth "/lab/scenes/$scene" "$@" | tail -1 |
    python3 -I -c 'import json,sys; print(json.dumps(dict(scene=sys.argv[1], config=sys.argv[2], **json.load(sys.stdin))))' "$scene" "$label" | tee -a "$out"
}

depth() {
  local v s out=$LAB/results/held-out-depth.jsonl
  : > "$out"
  for v in $held; do
    s=ark_$v
    score "$out" "$s" sensor sensor
    score "$out" "$s" "sensor x1.0174" sensor --depth-scale 1.0174
    score "$out" "$s" "promptda 504" "/lab/runs/depth/${s}__pda"
    score "$out" "$s" "promptda 756" "/lab/runs/depth/${s}__pda756"
    score "$out" "$s" "promptda transparent 504" "/lab/runs/depth/${s}__pdat"
    s=arc_$v
    score "$out" "$s" sensor sensor
    score "$out" "$s" "promptda, sensor pixels only" "/lab/runs/depth/${s}__pda" --on-sensor
    score "$out" "$s" "promptda, all pixels" "/lab/runs/depth/${s}__pda"
  done
}

mesh() {
  local v out=/lab/results/held-out-mesh.jsonl
  rm -f "$LAB/results/held-out-mesh.jsonl"
  for v in $held; do
    lab python /bench/grid.py "$out" "/lab/scenes/ark_$v" \
      sensor "--depth sensor" scaled "--depth-scale 1.0174" promptda "--depth /lab/runs/depth/ark_${v}__pda" \
      promptda756 "--depth /lab/runs/depth/ark_${v}__pda756" transparent "--depth /lab/runs/depth/ark_${v}__pdat" reference "--depth gt" --trials 3
    lab python /bench/grid.py "$out" "/lab/scenes/arc_$v" \
      sensor "--depth sensor" promptda "--depth /lab/runs/depth/arc_${v}__pda" reference "--depth gt" --trials 3
  done
}

holefill() {
  lab python /bench/study_holefill.py /lab/results/holefill-tuning.jsonl tuning none promptda-everywhere \
    {nearest,harmonic,guided,promptda}:{4,8,16,0}
  lab python /bench/study_holefill.py /lab/results/holefill-held-out.jsonl held-out none promptda-everywhere \
    nearest:4 harmonic:4 guided:0 promptda:4
}

int8() {
  local v out=$LAB/results/int8.jsonl
  : > "$out"
  for v in $held; do
    light python /bench/onnx_depth.py "/lab/scenes/arc_$v" "/lab/runs/depth/arc_${v}__int8" /lab/runs/rt/promptda-int8.onnx --threads 3
    score "$out" "arc_$v" "bf16, all pixels" "/lab/runs/depth/arc_${v}__pda"
    score "$out" "arc_$v" "int8, all pixels" "/lab/runs/depth/arc_${v}__int8"
    local kind
    for kind in pda int8; do
      lab python /bench/grid.py /lab/results/int8.jsonl "/lab/scenes/arc_$v" "$kind" "--depth /lab/runs/depth/arc_${v}__$kind" --trials 1
    done
  done
}

sweeps() { lab python /bench/study_sweeps.py /lab/results/sweeps.jsonl; }
poses() { lab python /bench/study_poses.py /lab/results/poses.jsonl; }
objects() { lab python /bench/objects.py /lab/results/objects.jsonl; }
screening() { models python /bench/study_screening.py /lab/results/screening.jsonl; }

runtimes() {
  local r t out
  rm -f "$LAB/results/runtimes.jsonl"
  for t in 1 2 3; do
    for r in torch torch-bf16 ort ort-int8 openvino openvino-int8; do
      out=/lab/runs/rt
      CORES=1 THREADS=1 models python /bench/measure.py /lab/results/runtimes.jsonl 900 stage=runtime "runtime=$r" "trial=$t" -- \
        python /bench/runtimes.py /lab/scenes/ark_$tuning /lab/weights/pda-vits "$out" "$r" >/dev/null
    done
  done
}

rooms() {
  local dir=$LAB/runs/rooms bundle name
  rm -rf "$dir/proposals"
  mkdir -p "$dir/proposals"
  lab python /bench/room_study.py prepare /lab/runs/rooms
  for bundle in "$dir"/bundles/*/; do
    name=$(basename "$bundle")
    bun "$here/bench/baseline.ts" "$bundle" --no-planes > "$dir/proposals/$name@depth-only.json" || true
    bun "$here/bench/baseline.ts" "$bundle" --floor-only > "$dir/proposals/$name@floor.json" || true
    bun "$here/bench/baseline.ts" "$bundle" > "$dir/proposals/$name@floor-and-ceiling.json" || true
  done
  lab python /bench/room_study.py score /lab/runs/rooms > "$LAB/results/rooms.jsonl"
}

env() { "$here/envbench.sh" "$LAB/results/environment.jsonl"; }
e2e() { "$here/e2ebench.sh" "$LAB/results/keyframes.jsonl"; }
jobs() { "$here/jobs.py" check "$LAB/results/jobs.jsonl"; }
texture() { "$here/texturebench.sh" "$LAB/results/texture.jsonl"; }
viewer() {
  local glbs=() s
  for s in room object; do glbs+=("$LAB"/runs/texture/$s/{512,1024,2048,4096}.glb); done
  glbs+=("$LAB/runs/e2e/arcore+nearest-45261179-60.glb") # measured and inferred surface in one file
  "$here/viewerbench.sh" "$LAB/results/viewer.jsonl" "${glbs[@]}"
}

for step in "$@"; do "$step"; done
