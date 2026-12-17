#!/bin/sh
# Produce every optimisation variant of one GLB. Runs inside spatial-import-followup:gltf.
#   optimize_variants.sh <input.glb> <out-dir>
# gltfpack-native (official v1.3 Linux build) must be on PATH for the KTX2 variants: the npm build has no BasisU.
# Writes <out-dir>/<name>__<variant>.glb and prints "<name> <variant> <exit> <milliseconds>" per variant.
set -u
in=$1
out=$2
name=$(basename "$in" .glb)

run() {
  variant=$1
  shift
  target="$out/${name}__$variant.glb"
  rm -f "$target"
  start=$(date +%s%N)
  "$@" >"/tmp/$variant.log" 2>&1
  code=$?
  [ -s "$target" ] || { [ $code -eq 0 ] && code=99; }
  echo "$name $variant $code $((($(date +%s%N) - start) / 1000000))"
}

o() { echo "$out/${name}__$1.glb"; }

# Container-level or structural rewrites; no intended change to geometry or pixels.
run gt-copy gltf-transform copy "$in" "$(o gt-copy)"
run gt-dedup gltf-transform dedup "$in" "$(o gt-dedup)"
run gt-reorder gltf-transform reorder "$in" "$(o gt-reorder)"
# Lossy vertex precision, same topology.
run gt-quantize gltf-transform quantize "$in" "$(o gt-quantize)"
run gt-meshopt gltf-transform meshopt "$in" "$(o gt-meshopt)" --level medium
run gt-draco gltf-transform draco "$in" "$(o gt-draco)"
run gp-default gltfpack -i "$in" -o "$(o gp-default)"
run gp-keep gltfpack -i "$in" -o "$(o gp-keep)" -kn -km -ke
run gp-keep-cc gltfpack -i "$in" -o "$(o gp-keep-cc)" -kn -km -ke -cc
run gp-keep-noq gltfpack -i "$in" -o "$(o gp-keep-noq)" -kn -km -ke -noq
# Lossy topology.
run gt-simplify50 gltf-transform simplify "$in" "$(o gt-simplify50)" --ratio 0.5 --error 0.001
run gp-simplify50 gltfpack -i "$in" -o "$(o gp-simplify50)" -kn -km -ke -noq -si 0.5 -se 0.001
# Lossy pixels.
run gt-resize2k gltf-transform resize "$in" "$(o gt-resize2k)" --width 2048 --height 2048
run gt-resize1k gltf-transform resize "$in" "$(o gt-resize1k)" --width 1024 --height 1024
run gt-webp gltf-transform webp "$in" "$(o gt-webp)"
run gp-ktx2-etc1s gltfpack-native -i "$in" -o "$(o gp-ktx2-etc1s)" -kn -km -ke -noq -tc
run gp-ktx2-uastc gltfpack-native -i "$in" -o "$(o gp-ktx2-uastc)" -kn -km -ke -noq -tu
# The one-command preset, to see what its defaults do to an editable item.
run gt-optimize gltf-transform optimize "$in" "$(o gt-optimize)"
