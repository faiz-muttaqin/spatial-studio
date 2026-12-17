#!/usr/bin/env bash
# Download references, datasets and weights into $LAB (about 5 GB). Nothing here belongs in Git.
# Read the licence column in docs/spatial-studio/RECONSTRUCTION-BENCHMARK-RESULTS.md first.
# usage: LAB=/path/to/lab fetch.sh [refs|datasets|weights|verify]...
set -euo pipefail
: "${LAB:?set LAB to an empty folder outside the repository}"
here=$(cd "$(dirname "$0")" && pwd)
get() { mkdir -p "$(dirname "$LAB/$2")"; [ -s "$LAB/$2" ] || { curl -fsSL --retry 3 -o "$LAB/$2.part" "$1" && mv "$LAB/$2.part" "$LAB/$2"; }; }
pin() { [ -d "$LAB/$2" ] || { git init -q "$LAB/$2"; git -C "$LAB/$2" fetch -q --depth 1 "https://github.com/$1" "$3"; git -C "$LAB/$2" checkout -q FETCH_HEAD; git -C "$LAB/$2" submodule update -q --init --depth 1; }; }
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
  local apple=https://docs-assets.developer.apple.com/ml-research/datasets/arkitscenes/v1/raw/Validation v a
  get https://cvg.cit.tum.de/rgbd/dataset/freiburg1/rgbd_dataset_freiburg1_desk.tgz datasets/tum/fr1_desk.tgz
  # --no-same-owner: RTAB-Map writes a calibration file beside the images and drops every frame, with exit 0, if it cannot.
  tar xzf "$LAB/datasets/tum/fr1_desk.tgz" -C "$LAB/datasets/tum" --no-same-owner
  for v in 48458489 45261179 42898818 48018367; do
    for a in highres_depth.zip lowres_depth.zip confidence.zip vga_wide.zip vga_wide_intrinsics.zip lowres_wide.traj; do
      get "$apple/$v/$a" "datasets/arkit/$v/$a"
      [[ $a == *.zip ]] && python3 -I -m zipfile -e "$LAB/datasets/arkit/$v/$a" "$LAB/datasets/arkit/$v/"
    done
  done
}
weights() {
  local hf=https://huggingface.co r
  for r in DA3-SMALL:da3-small DA3-BASE:da3-base DA3METRIC-LARGE:da3metric-large; do
    get $hf/depth-anything/${r%:*}/resolve/main/model.safetensors weights/${r#*:}/model.safetensors
    get $hf/depth-anything/${r%:*}/resolve/main/config.json weights/${r#*:}/config.json
  done
  get $hf/depth-anything/prompt-depth-anything-vits/resolve/main/model.ckpt weights/pda-vits/model.ckpt
  get $hf/depth-anything/prompt-depth-anything-vits-transparent/resolve/main/model.ckpt weights/pda-vits-transparent/model.ckpt
  get $hf/robbyant/lingbot-depth-pretrain-vitl-14-v0.5/resolve/main/model.pt weights/lingbot-v05/model.pt
  get $hf/robbyant/lingbot-depth-postrain-dc-vitl14/resolve/main/model.pt weights/lingbot-dc/model.pt
  get $hf/facebook/map-anything-apache-v1/resolve/main/model.safetensors weights/mapanything-apache-v1/model.safetensors
  get $hf/facebook/map-anything-apache-v1/resolve/main/config.json weights/mapanything-apache-v1/config.json
  for r in depth-anything-base-f32 depth-anything-base-q8_0 depth-anything-base-q4_k depth-anything2-metric-hypersim-small-f32 depth-anything2-metric-hypersim-small-q8_0 depth-anything2-metric-hypersim-small-q4_k; do
    get $hf/mudler/depth-anything.cpp-gguf/resolve/main/$r.gguf weights/gguf/$r.gguf
  done
}
verify() { (cd "$LAB" && sha256sum --check --quiet "$here/checksums.sha256") && echo "all checksums match"; }
for step in "${@:-refs datasets weights verify}"; do for s in $step; do "$s"; done; done
