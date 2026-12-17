#!/usr/bin/env bash
# Regenerate ../fixtures/android-session with the Android companion's own ScanBundle.kt, compiled for a plain JVM.
# No device, no Android SDK. Needs Docker and the recon-lab:base image.
# usage: make-fixture.sh WORKDIR      (WORKDIR caches the compiler; it must be outside the repository)
set -euo pipefail
work=$(mkdir -p "$1" && cd "$1" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
bench=$(cd "$here/../.." && pwd)
app=$(cd "$bench/../../../apps/android/app/src/main/java/com/faizmuttaqin/spatialstudio" && pwd)
jdk=eclipse-temurin@sha256:a23dfdaf46f0fed2a5332565fe504fc02cfe0149ca68f6a58722ab96020cf68d

get() {
  [ -s "$work/$2" ] || { curl -fsSL --retry 3 -o "$work/$2.part" "$1" && mv "$work/$2.part" "$work/$2"; }
  echo "$3  $work/$2" | sha256sum --check --quiet
}
maven=https://repo1.maven.org/maven2/org/jetbrains/kotlinx
get https://github.com/JetBrains/kotlin/releases/download/v2.0.21/kotlin-compiler-2.0.21.zip kotlin-compiler.zip "0352c0a45bd22f80f6b26e485cd04da8047baa5de54865281fb9f89a4a7bcf2a"
get $maven/kotlinx-serialization-json-jvm/1.7.3/kotlinx-serialization-json-jvm-1.7.3.jar kotlinx-serialization-json-jvm.jar b1e9138499ed8d20375edda3f2b1c95f3103a258eff6af9edc5ea07100f2b29c
get $maven/kotlinx-serialization-core-jvm/1.7.3/kotlinx-serialization-core-jvm-1.7.3.jar kotlinx-serialization-core-jvm.jar f0adde45864144475385cf4aa7e0b7feb27f61fcf9472665ed98cc971b06b1eb
[ -d "$work/unpacked" ] || { mkdir "$work/unpacked"; python3 -I -m zipfile -e "$work/kotlin-compiler.zip" "$work/unpacked"; chmod +x "$work"/unpacked/kotlinc/bin/*; }

run=$(mktemp -d "$work/run.XXXXXX")
trap 'rm -rf "$run"' EXIT
mkdir "$run/src" "$run/out"
cp "$app"/scan/{ScanBundle.kt,ImageConversion.kt,PoseMath.kt,TrajectoryRecorder.kt,SensorMath.kt,BoundaryMarking.kt,LightEstimates.kt} \
   "$app"/util/{Hashing.kt,JsonUtil.kt} "$app/bridge/BridgeProtocol.kt" "$here/Driver.kt" "$here/LightEstimate.kt" "$run/src/"
# The sensor data classes share a file with code that needs Android, so only they are taken.
{ printf 'package com.faizmuttaqin.spatialstudio.scan\n\n'; sed -n '/^class DeviceOrientationData/,/^class SensorRecorder/p' "$app/scan/SensorRecorder.kt" | sed '/^class SensorRecorder/d'; } > "$run/src/SensorData.kt"

docker run --rm --network none -v "$bench":/bench:ro -v "$run":/run-dir -e PYTHONPATH=/bench recon-lab:base python /bench/tests/android-writer/frames.py /run-dir/input
docker run --rm --network none -v "$work":/k:ro -v "$run":/run-dir -w /run-dir "$jdk" sh -c '
  jars=/k/kotlinx-serialization-json-jvm.jar:/k/kotlinx-serialization-core-jvm.jar
  /k/unpacked/kotlinc/bin/kotlinc -J-Xmx1500m -nowarn -classpath $jars src/*.kt -include-runtime -d out/writer.jar &&
  java -cp out/writer.jar:$jars DriverKt input/session input/frames.tsv'

dest="$bench/tests/fixtures/android-session"
rm -rf "$dest"
mkdir -p "$(dirname "$dest")"
cp -r "$run/input/session" "$dest"
cp "$run/input/expected.json" "$dest.expected.json"
echo "wrote $dest"
