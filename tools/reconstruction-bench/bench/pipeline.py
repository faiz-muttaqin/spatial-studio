"""One complete reconstruction: depth refinement, fusion, simplification, texture baking, GLB export.

usage: pipeline.py SCENE OUT.glb [--fill none|nearest|promptda] [--depth-scale S] [--model M.onnx] [--triangles N] [--texture PX]

Prints one JSON object: wall seconds per stage, frames used, and what the output is made of. Each stage is
announced on stderr as `stage <name>` when it starts, so a supervisor can tell where a job is.
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

BENCH = Path(__file__).resolve().parent

a = argparse.ArgumentParser()
a.add_argument("scene")
a.add_argument("out")
a.add_argument("--fill", choices=["none", "nearest", "promptda"], default="none")
a.add_argument("--depth-scale", default="1")
a.add_argument("--model")
a.add_argument("--triangles", default="20000")
a.add_argument("--texture", default="1024")
o = a.parse_args()
if (o.fill == "promptda") != bool(o.model):
    a.error("--model goes with --fill promptda")
threads = os.environ.get("OMP_NUM_THREADS", "3")
stages = {}


def run(name, script, *args):
    print(f"stage {name}", file=sys.stderr, flush=True)
    t0 = time.time()
    r = subprocess.run([sys.executable, str(BENCH / script), *map(str, args)], stdout=subprocess.PIPE, text=True)
    stages[name] = round(time.time() - t0, 2)
    if r.returncode:
        sys.stderr.write(r.stdout[-2000:])
        sys.exit(f"stage {name} failed with exit code {r.returncode}")
    return json.loads(r.stdout.strip().splitlines()[-1])


with tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp)
    fill = []
    if o.fill == "promptda":
        run("depth-model", "onnx_depth.py", o.scene, tmp / "depth", o.model, "--threads", threads)
        run("hole-fill", "holefill.py", o.scene, tmp / "fill", "--method", "model", "--source", tmp / "depth", "--max-hole", "4")
        fill = ["--fill", tmp / "fill"]
    elif o.fill == "nearest":
        run("hole-fill", "holefill.py", o.scene, tmp / "fill", "--method", "nearest", "--max-hole", "4")
        fill = ["--fill", tmp / "fill"]
    fused = run("fuse", "fuse.py", o.scene, tmp / "mesh.ply", "--depth-scale", o.depth_scale, *fill)
    glb = run("export", "to_glb.py", o.scene, tmp / "mesh.ply", o.out, "--triangles", o.triangles, "--texture", o.texture)

print(json.dumps(dict(stages=stages, export={k: glb[k] for k in ("simplify_s", "unwrap_s", "bake_s")}, frames=fused["frames"],
                      frames_expected=fused["frames_expected"], skipped=fused["skipped"], triangles=glb["triangles"],
                      glb_mb=glb["glb_mb"], provenance=glb["provenance"])))
