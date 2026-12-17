#!/usr/bin/env bash
# Download references, datasets and weights into $LAB (about 13 GB), each at a pinned revision, and check them
# against checksums.sha256. Nothing here belongs in Git. Read the licence table in
# docs/spatial-studio/RECONSTRUCTION-BENCHMARK-RESULTS.md first.
# usage: LAB=/path/to/lab fetch.sh [refs|datasets|weights|verify]...
set -euo pipefail
: "${LAB:?set LAB to an empty folder outside the repository}"
here=$(cd "$(dirname "$0")" && pwd)
get() {
  mkdir -p "$(dirname "$LAB/$2")"
  [ -s "$LAB/$2" ] || { curl -fsSL --retry 5 --retry-delay 2 --speed-limit 1000 --speed-time 120 -o "$LAB/$2.part" "$1" && mv "$LAB/$2.part" "$LAB/$2"; }
}
pin() {
  [ -d "$LAB/$2" ] && return
  git init -q "$LAB/$2"
  git -C "$LAB/$2" fetch -q --depth 1 "https://github.com/$1" "$3"
  git -C "$LAB/$2" checkout -q FETCH_HEAD
  git -C "$LAB/$2" submodule update -q --init --depth 1
}
refs() {
  pin DepthAnything/PromptDA refs/PromptDA 9161547ca7151e14fcc8f490ad3cc02fa9437483
  pin ByteDance-Seed/Depth-Anything-3 refs/Depth-Anything-3 3d835ec1a5802d64a8b8b15f817a1ab54809bfe4
  pin facebookresearch/map-anything refs/map-anything b9e220cd778b8559e8a868a553bc6890e684ae94
  pin Robbyant/lingbot-depth refs/lingbot-depth f3a237e434ae987bc38281476d6cfb5df3e4d739
  pin localai-org/depth-anything.cpp refs/depth-anything.cpp 14f7461d1f704761a038ac9f50dbde8fdb7275e2
  # MapAnything loads its encoder definition through torch.hub, and the benchmark containers have no network.
  pin facebookresearch/dinov2 torch/hub/facebookresearch_dinov2_main 7764ea0f912e53c92e82eb78a2a1631e92725fc8
  echo github.com_facebookresearch_dinov2 > "$LAB/torch/hub/trusted_list"
}
datasets() {
  local apple=https://docs-assets.developer.apple.com/ml-research/datasets/arkitscenes/v1/raw/Validation v a n
  get https://cvg.cit.tum.de/rgbd/dataset/freiburg1/rgbd_dataset_freiburg1_desk.tgz datasets/tum/fr1_desk.tgz
  # --no-same-owner: RTAB-Map writes a calibration file beside the images and drops every frame, with exit 0, if it cannot.
  [ -d "$LAB/datasets/tum/rgbd_dataset_freiburg1_desk" ] || tar xzf "$LAB/datasets/tum/fr1_desk.tgz" -C "$LAB/datasets/tum" --no-same-owner
  for v in 48458489 45261179 42898818 48018367; do
    for a in highres_depth.zip lowres_depth.zip confidence.zip vga_wide.zip vga_wide_intrinsics.zip lowres_wide.traj; do
      get "$apple/$v/$a" "datasets/arkit/$v/$a"
      if [[ $a == *.zip && ! -d "$LAB/datasets/arkit/$v/${a%.zip}" ]]; then
        python3 -I -m zipfile -e "$LAB/datasets/arkit/$v/$a" "$LAB/datasets/arkit/$v/"
      fi
    done
  done
  for n in ACE_Coffee_Mug_Kristen_16_oz_cup Black_Decker_Stainless_Steel_Toaster_4_Slice Crayola_Bonus_64_Crayons \
           Reebok_ULTIMATIC_2V Room_Essentials_Salad_Plate_Turquoise Schleich_Lion_Action_Figure; do
    get "https://fuel.gazebosim.org/1.0/GoogleResearch/models/$n/1/$n.zip" "datasets/objects/$n.zip"
  done
}
weight() {
  local folder=$1 repo=$2 rev=$3 f
  shift 3
  for f in "$@"; do get "https://huggingface.co/$repo/resolve/$rev/$f" "weights/$folder/$f"; done
}
weights() {
  weight da3-small depth-anything/DA3-SMALL e08cab65ca0ec38e7826075418411ab90cab4da3 model.safetensors config.json
  weight da3-base depth-anything/DA3-BASE f4a6c9b3c95e41c82048423d3493a81ec3fa810e model.safetensors config.json
  weight da3metric-large depth-anything/DA3METRIC-LARGE 4010e39f3634a45bc60553321fb49fb760bd594e model.safetensors config.json
  weight pda-vits depth-anything/prompt-depth-anything-vits bdc8715134ff95362ffd0402748c6f08071bc1e4 model.ckpt
  weight pda-vits-transparent depth-anything/prompt-depth-anything-vits-transparent 9380192c7acb15653561cde3e6505c6c7067a51e model.ckpt
  weight lingbot-v05 robbyant/lingbot-depth-pretrain-vitl-14-v0.5 79204ed6b837f4fdd192cf563e59481fecfa0295 model.pt
  weight lingbot-dc robbyant/lingbot-depth-postrain-dc-vitl14 d1b06f7538d4b56387412799c528542c795df169 model.pt
  weight mapanything-apache-v1 facebook/map-anything-apache-v1 59bcb2c461d5439939f91e5608877db5c58363eb model.safetensors config.json
  weight gguf mudler/depth-anything.cpp-gguf c6777c9f402fc5e2b840c0e5ac42ef1286763547 \
    depth-anything-base-f32.gguf depth-anything-base-q8_0.gguf depth-anything-base-q4_k.gguf \
    depth-anything2-metric-hypersim-small-f32.gguf depth-anything2-metric-hypersim-small-q8_0.gguf depth-anything2-metric-hypersim-small-q4_k.gguf
}
verify() { (cd "$LAB" && sha256sum --check --quiet "$here/checksums.sha256") && echo "all checksums match"; }
for step in "${@:-refs datasets weights verify}"; do for s in $step; do "$s"; done; done
