"""Fuse and score many configurations of one scene in a single container.

usage: grid.py RESULTS.jsonl SCENE LABEL "fuse args" [LABEL "fuse args" ...] [--trials N] [--keep DIR] [--score-scene SCENE]
Each configuration is timed `--trials` times in fresh processes through measure.py, then scored once:
the fusion gives the same surface each time, which the trials verify. Vertex order differs between runs.
"""
import argparse
import hashlib
import json
import shlex
import subprocess
import sys
from pathlib import Path

import numpy as np
import open3d as o3d

a = argparse.ArgumentParser()
a.add_argument("results")
a.add_argument("scene")
a.add_argument("pairs", nargs="+")
a.add_argument("--trials", type=int, default=1)
a.add_argument("--keep", default="/lab/runs/meshes")
a.add_argument("--score-scene")
o = a.parse_args()
name = Path(o.scene).name
score = Path(o.score_scene or o.scene)
for label, extra in zip(o.pairs[::2], o.pairs[1::2]):
    mesh = Path(o.keep) / f"{name}__{label}.ply"
    hashes = []
    for t in range(1, o.trials + 1):
        subprocess.run([sys.executable, "/bench/measure.py", o.results, "240", "stage=fuse", f"scene={name}", f"config={label}", f"trial={t}", "--",
                        sys.executable, "/bench/fuse.py", o.scene, str(mesh), *shlex.split(extra)], check=True, stdout=subprocess.DEVNULL)
        v = np.asarray(o3d.io.read_triangle_mesh(str(mesh)).vertices).round(4)
        hashes.append(hashlib.sha256(v[np.lexsort(v.T)].tobytes()).hexdigest())
    r = subprocess.run([sys.executable, "/bench/evaluate.py", "mesh", str(score), str(mesh)], capture_output=True, text=True)
    rec = dict(stage="score", scene=name, config=label, args=extra, identical_trials=len(set(hashes)) == 1)
    rec |= json.loads(r.stdout) if r.returncode == 0 else dict(status="error", log=r.stderr[-400:])
    with open(o.results, "a") as f:
        f.write(json.dumps(rec) + "\n")
    show = {k: rec.get(k) for k in ("config", "acc_median", "comp_mean", "chamfer", "f_5cm", "f_2cm", "dim_width", "dim_length", "dim_height", "triangles", "status")}
    print(name, {k: v for k, v in show.items() if v is not None}, flush=True)
