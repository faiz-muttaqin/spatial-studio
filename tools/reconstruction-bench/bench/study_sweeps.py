"""Keyframe count, voxel size, simplification, and glass and mirror rooms, each through fuse.py and evaluate.py.

usage: study_sweeps.py OUT.jsonl      (needs the ark_48458489 and syn_* scenes)
"""
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import evaluate
from scene import Scene

BENCH = Path(__file__).resolve().parent
out = sys.argv[1]
open(out, "w").close()


def tool(script, *args):
    r = subprocess.run([sys.executable, str(BENCH / script), *map(str, args)], capture_output=True, text=True, check=True)
    return json.loads(r.stdout.strip().splitlines()[-1])


def record(**row):
    with open(out, "a") as f:
        f.write(json.dumps(row) + "\n")
    print({k: row[k] for k in ("sweep", "scene", "config", "f_5cm") if k in row}, flush=True)


with tempfile.TemporaryDirectory() as tmp:
    mesh = Path(tmp) / "mesh.ply"
    for name in ("ark_48458489", "syn_box"):
        scene = f"/lab/scenes/{name}"
        total = len(Scene(scene).frames)
        for n in (10, 15, 20, 30, 40, 60):
            if n > total:
                continue
            tool("fuse.py", scene, mesh, "--frames", n)
            record(sweep="keyframes", scene=name, config=n, **evaluate.mesh(Scene(scene), str(mesh), 300000))
        for voxel in (0.01, 0.02, 0.03, 0.05):
            t0 = time.process_time()
            start = time.time()
            fused = tool("fuse.py", scene, mesh, "--voxel", voxel)
            record(sweep="voxel", scene=name, config=voxel, fuse_wall_s=round(time.time() - start, 2),
                   **evaluate.mesh(Scene(scene), str(mesh), 300000))

    scene = "/lab/scenes/ark_48458489"
    tool("fuse.py", scene, mesh)
    for triangles in (80000, 40000, 20000, 10000, 5000, 2000):
        small = Path(tmp) / "small.ply"
        glb = tool("to_glb.py", scene, mesh, Path(tmp) / "out.glb", "--triangles", triangles, "--texture", 1024, "--simplified", small)
        record(sweep="simplify", scene="ark_48458489", config=triangles, glb_mb=glb["glb_mb"], **evaluate.mesh(Scene(scene), str(small), 300000))

    for name in ("syn_box", "syn_glass", "syn_mirror"):
        scene = f"/lab/scenes/{name}"
        tool("fuse.py", scene, mesh)
        record(sweep="surfaces", scene=name, config="sensor", **evaluate.mesh(Scene(scene), str(mesh), 300000))
