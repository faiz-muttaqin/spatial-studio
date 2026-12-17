#!/usr/bin/env python3
"""Run one benchmark suite in fresh, offline, resource-limited containers.

    bench.py <suite> <work-dir> <results.jsonl> [--only <substring>]

<work-dir> holds fixtures/ and src/ as described in ../README.md. Every trial gets a new
container (2 CPUs, 2 GiB, no network, read-only root, nonroot) and a new output directory.
Wall time, CPU time and memory are taken inside the container by env/measure.c, so container
start-up is excluded; host-side wall time including start-up is recorded as docker_wall_s.
Output of each case's first trial is kept under <work-dir>/out/bench/<suite>/<case>/.
"""

import argparse
import hashlib
import json
import os
import shutil
import statistics
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
LIMITS = [
    "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--user", "65534:65534", "--cpus", "2", "--memory", "2g", "--memory-swap", "2g",
    "--oom-score-adj", "900", "--pids-limit", "256",
    "--tmpfs", "/tmp:rw,nosuid,size=256m", "-e", "HOME=/tmp",
]
DEBIAN = "debian@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0"
NODE = "node@sha256:8aab0e10f343ab58893adc2250a47ec2bd1d3bf0d255e2d971a3045abbaea4e1"
IMG = "spatial-import-followup:"
BLENDER = "spatial-import-eval:numpy"


def dwg_suite(work):
    data = work / "fixtures/dwg/libredwg-test-data"
    acad = work / "src/acadrust-build/target/release/examples"
    ocs = work / "src/opencadstudio-build/target/release/OpenCADStudio"
    base = {f"{data}": "/data", f"{acad}": "/acadrust", f"{ocs}": "/usr/local/bin/OpenCADStudio", f"{HERE}": "/scripts"}
    fixtures = [
        # id, path, metres per drawing unit, trials, timeout
        ("ts1-2000", "2000/TS1.dwg", 0.0254, 5, 120),
        ("cone-2000", "2000/Cone.dwg", 0.0254, 5, 120),
        ("example-2000", "example_2000.dwg", 0.001, 5, 120),
        ("example-2018", "example_2018.dwg", 0.001, 5, 120),
        ("surface-2004", "2004/Surface.dwg", 0.001, 5, 180),
        ("atmos-2007", "2007/ATMOS-DC22S.dwg", 0.001, 3, 300),
    ]
    cases = []
    for fid, path, unit, trials, timeout in fixtures:
        src = f"/data/{path}"
        stem = Path(path).stem

        def case(route, stage, image, command, extra=None):
            cases.append({
                "case": f"{fid}.{route}", "fixture": fid, "route": route, "stage": stage, "image": image,
                "mounts": {**base, **(extra or {})}, "command": command, "trials": trials, "timeout": timeout,
                "input": data / path,
            })

        ocs_step = f"printf 'STEPOUT /out/model.step\\n' > /tmp/s.scr && OpenCADStudio --each /tmp/s.scr {src}"
        ocs_stl = f"printf 'STLOUT /out/model.stl\\n' > /tmp/s.scr && OpenCADStudio --each /tmp/s.scr {src}"
        case("acadrust-direct", "end-to-end", DEBIAN, ["/acadrust/dwg2glb", src, "/out"])
        if fid in ("cone-2000", "atmos-2007"):
            case("acadrust-direct-0.1mm", "end-to-end", DEBIAN,
                 ["/acadrust/dwg2glb", src, "/out", "--tolerance", f"{0.0001 / unit:.8f}"])
        case("ocs-step-occt", "end-to-end", IMG + "occt",
             ["sh", "-c", f"{ocs_step} && occt_convert convert /out/model.step /out/model.glb 0.1 20"])
        case("ocs-stl-three", "end-to-end", IMG + "gltf",
             ["sh", "-c", f"{ocs_stl} && node /scripts/stl_to_glb.mjs /out/model.stl /out/model.glb {unit}"])
        case("ocs-step-only", "partial: DWG to STEP", DEBIAN, ["sh", "-c", ocs_step])
        case("ocs-stl-only", "partial: DWG to STL", DEBIAN, ["sh", "-c", ocs_stl])
        case("acadrust-parse", "parser-only", DEBIAN, ["/acadrust/parse_only", src])
        case("libredwg-parse", "parser-only", IMG + "libredwg", ["dwgread", src])
        case("libredwg-wasm-parse", "parser-only", NODE, ["node", "/wasm/wasm-parse.mjs", src],
             {f"{work}/fixtures/libredwg-wasm": "/wasm"})
        case("libredwg-dxf", "partial: DWG to DXF", IMG + "libredwg", ["dwg2dxf", "-y", "-o", "/out/model.dxf", src])
        case("dwg-rs-direct", "end-to-end", DEBIAN, ["/bin-extra/dwg-to-gltf", src, "/out/model.glb"],
             {f"{work}/fixtures/bin": "/bin-extra"})
    return cases


def step_suite(work):
    cases = []
    mounts = {f"{work}/fixtures/step": "/in", f"{HERE}": "/scripts"}
    fixtures = ["box-400x300x200", "cylinder-r100-h400", "sphere-r150", "torus-R200-r50",
                "plate-400x300x20-hole-r60", "fillet-400x300x200-r30", "assembly-cabinet", "grid-144-drilled-plates"]
    for name in fixtures:
        common = {"fixture": name, "trials": 5, "timeout": 180, "mounts": mounts, "input": work / f"fixtures/step/{name}.step"}
        for label, linear, angular in [("coarse", "1", "30"), ("default", "0.1", "20"), ("fine", "0.01", "5")]:
            cases.append({**common, "case": f"{name}.occt-{label}", "route": f"occt-glb {linear} mm / {angular} deg",
                          "stage": "end-to-end", "image": IMG + "occt",
                          "command": ["occt_convert", "convert", f"/in/{name}.step", "/out/model.glb", linear, angular]})
        cases.append({**common, "case": f"{name}.occt-stl", "route": "occt-stl 0.1 mm / 20 deg then three.js",
                      "stage": "end-to-end", "image": IMG + "occt", "trials": 1,
                      "command": ["occt_convert", "convert", f"/in/{name}.step", "/out/model.stl", "0.1", "20"]})
        cases.append({**common, "case": f"{name}.freecad-default", "route": "freecad-glb 0.1 mm / 20 deg",
                      "stage": "end-to-end", "image": IMG + "freecad", "env": {"STEP_IN": f"/in/{name}.step", "GLB_OUT": "/out/model.glb"},
                      "command": ["freecadcmd", "/scripts/freecad_step.py"]})
    return cases


def blender_suite(work):
    cases = []
    proto = HERE.parents[4] / "../tools/model-import"

    def export(fid, path, trials, timeout=180):
        cases.append({
            "case": f"{fid}.export", "fixture": fid, "route": "blender export, modifiers applied", "stage": "end-to-end",
            "image": BLENDER, "trials": trials, "timeout": timeout, "input": work / path,
            "mounts": {f"{(work / path).parent}": "/in", f"{HERE}": "/scripts"},
            "command": ["blender", "-b", "--factory-startup", "-Y", "--python-exit-code", "1", f"/in/{Path(path).name}",
                        "--python", "/scripts/blender_export.py", "--", "apply", "/out/model.glb"],
        })

    def compare(fid, path, trials):
        cases.append({
            "case": f"{fid}.compare", "fixture": fid, "route": "blender export + re-import comparison", "stage": "end-to-end",
            "image": BLENDER, "trials": trials, "timeout": 180, "input": work / path,
            "mounts": {f"{(work / path).parent}": "/in", f"{proto.resolve()}": "/tools"},
            "command": ["blender", "-b", "--factory-startup", "-Y", "--python-exit-code", "1", f"/in/{Path(path).name}",
                        "--python", "/tools/blender_compare.py", "--", "/out/model.glb", "/out/report.json"],
        })

    for name in ["small", "textured-modifier", "many-objects", "BlenderDefault_276", "SuzanneSubdiv_252",
                 "TexturedPlane_ImageUvPacked_248"]:
        export(name, f"fixtures/blend-original/{name}.blend", 5)
    for name in ["small", "textured-modifier", "many-objects"]:
        compare(name, f"fixtures/blend-original/{name}.blend", 3)
    export("dense-1m", "fixtures/blend-followup/dense-1m.blend", 3)
    export("texture-4k", "fixtures/blend-followup/texture-4k.blend", 3)
    export("cabinet-moving", "fixtures/blend-followup/cabinet-moving.blend", 3)
    return cases


def optimize_suite(work):
    cases = []
    native = work / "fixtures/bin/gltfpack-native/gltfpack"
    mounts = {f"{work}/fixtures/glb": "/in", f"{native}": "/usr/local/bin/gltfpack-native"}
    out = "/out/model.glb"

    def add(name, variant, command):
        src = f"/in/{name}.glb"
        cases.append({
            "case": f"{name}.{variant}", "fixture": name, "route": variant, "stage": "glb-to-glb", "image": IMG + "gltf",
            "mounts": mounts, "trials": 3, "timeout": 240, "input": work / f"fixtures/glb/{name}.glb",
            "command": [x.replace("{in}", src) for x in command],
        })

    for name in ["BoomBox", "dense-1m", "texture-4k"]:
        add(name, "gt-dedup", ["gltf-transform", "dedup", "{in}", out])
        add(name, "gp-keep", ["gltfpack", "-i", "{in}", "-o", out, "-kn", "-km", "-ke"])
    for name in ["BoomBox", "dense-1m"]:
        add(name, "gt-draco", ["gltf-transform", "draco", "{in}", out])
        add(name, "gt-meshopt", ["gltf-transform", "meshopt", "{in}", out, "--level", "medium"])
        add(name, "gp-keep-cc", ["gltfpack", "-i", "{in}", "-o", out, "-kn", "-km", "-ke", "-cc"])
    add("dense-1m", "gp-simplify50", ["gltfpack", "-i", "{in}", "-o", out, "-kn", "-km", "-ke", "-noq", "-si", "0.5", "-se", "0.001"])
    add("dense-1m", "gt-simplify50", ["gltf-transform", "simplify", "{in}", out, "--ratio", "0.5", "--error", "0.001"])
    for name in ["BoomBox", "texture-4k"]:
        add(name, "gt-webp", ["gltf-transform", "webp", "{in}", out])
        add(name, "gt-resize1k", ["gltf-transform", "resize", "{in}", out, "--width", "1024", "--height", "1024"])
        add(name, "gp-ktx2-etc1s", ["gltfpack-native", "-i", "{in}", "-o", out, "-kn", "-km", "-ke", "-noq", "-tc"])
    add("BoomBox", "gp-ktx2-uastc", ["gltfpack-native", "-i", "{in}", "-o", out, "-kn", "-km", "-ke", "-noq", "-tu"])
    return cases


SUITES = {"dwg": dwg_suite, "step": step_suite, "blender": blender_suite, "optimize": optimize_suite}


def sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def run_trial(work, suite, case, trial, image_id):
    out = work / "out/bench" / suite / case["case"] / ("first" if trial == 1 else "again")
    shutil.rmtree(out, ignore_errors=True)
    out.mkdir(parents=True)
    os.chown(out, 65534, 65534)
    command = ["docker", "run", "--rm", *LIMITS, "-v", f"{work}/fixtures/bin/measure:/measure:ro", "-v", f"{out}:/out"]
    for host, inside in case["mounts"].items():
        command += ["-v", f"{host}:{inside}:ro"]
    for key, value in case.get("env", {}).items():
        command += ["-e", f"{key}={value}"]
    command += [case["image"], "/measure", str(case["timeout"]), *case["command"]]
    started = time.monotonic()
    done = subprocess.run(command, capture_output=True, text=True, errors="replace", timeout=case["timeout"] + 120)
    elapsed = time.monotonic() - started
    measure, lines = None, []
    for line in done.stdout.splitlines():
        if line.startswith('{"measure":1'):
            measure = json.loads(line)
            measure.pop("measure")
        elif line.strip():
            lines.append(line)
    outputs = {
        p.name: {"bytes": p.stat().st_size, "sha256": sha256(p)} for p in sorted(out.iterdir()) if p.is_file()
    }
    record = {
        "suite": suite, "case": case["case"], "fixture": case["fixture"], "route": case["route"], "stage": case["stage"],
        "trial": trial, "image": case["image"], "image_id": image_id,
        "input_bytes": case["input"].stat().st_size, "input_sha256": sha256(case["input"]),
        "measure": measure, "docker_exit": done.returncode, "docker_wall_s": round(elapsed, 3),
        "outputs": outputs,
        "stdout_tail": [x[:400] for x in lines[-6:]],
        "stderr_tail": [x[:400] for x in done.stderr.splitlines() if x.strip()][-6:],
    }
    if trial != 1:
        shutil.rmtree(out)
    return record


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("suite", choices=SUITES)
    parser.add_argument("work", type=Path)
    parser.add_argument("results", type=Path)
    parser.add_argument("--only", default="")
    args = parser.parse_args()
    work = args.work.resolve()
    cases = [c for c in SUITES[args.suite](work) if args.only in c["case"]]
    images = {}
    with open(args.results, "a") as sink:
        for case in cases:
            image = case["image"]
            if image not in images:
                images[image] = subprocess.check_output(
                    ["docker", "image", "inspect", "-f", "{{.Id}}", image], text=True).strip()
            walls = []
            for trial in range(1, case["trials"] + 1):
                record = run_trial(work, args.suite, case, trial, images[image])
                sink.write(json.dumps(record) + "\n")
                sink.flush()
                m = record["measure"]
                if m:
                    walls.append(m["wall_s"])
                # A deterministic failure or a timeout does not need repeating five times.
                if trial == 1 and (not m or m["exit"] != 0 or m["timed_out"]):
                    break
            summary = f"median {statistics.median(walls):8.3f}s n={len(walls)}" if walls else "no measurement"
            state = "ok" if m and m["exit"] == 0 and not m["timed_out"] else f"FAILED {m}"
            print(f"{case['case']:<48} {summary}  {state}", flush=True)


if __name__ == "__main__":
    sys.exit(main())
