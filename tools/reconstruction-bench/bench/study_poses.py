"""Camera poses: COLMAP with and without the capture's poses, and what ICP refinement does to good poses.

usage: study_poses.py OUT.jsonl      (needs tum_desk, ark_48018367, ark_45261179, ark_48458489, syn_box, syn_drift)
"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import evaluate
from scene import Scene

BENCH = Path(__file__).resolve().parent
out = sys.argv[1]
open(out, "w").close()


def tool(script, *args):
    r = subprocess.run([sys.executable, str(BENCH / script), *map(str, args)], capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError(f"{script}: {r.stderr[-500:]}")
    return json.loads(r.stdout.strip().splitlines()[-1])


def record(**row):
    with open(out, "a") as f:
        f.write(json.dumps(row) + "\n")
    print(row, flush=True)


modes = {"rgb": ["--inputs", "rgb"], "rgb+k": ["--inputs", "rgb,k"], "rgb+k/global": ["--inputs", "rgb,k", "--global-mapper"], "rgb+k+pose": ["--inputs", "rgb,k,pose"]}
with tempfile.TemporaryDirectory() as tmp:
    for name in ("tum_desk", "ark_48018367", "ark_45261179"):
        scene = f"/lab/scenes/{name}"
        for mode, args in modes.items():
            row = dict(study="colmap", scene=name, config=mode)
            try:
                work = Path(tmp) / "sfm"
                stats = tool("sfm.py", scene, work, *args)
                row |= {k: stats[k] for k in ("frames", "models", "points", "reproj_px") if k in stats}
                if mode == "rgb+k+pose":
                    row["note"] = "poses are given, so every image is registered by construction"
                else:
                    scored = tool("poses.py", scene, work / "poses.json")
                    row |= {k: scored[k] for k in ("registered", "ate_sim3_rmse_m", "scale_to_metric")}
            except Exception as e:
                row["error"] = str(e)
            record(**row)

    for name in ("ark_48458489", "syn_box", "syn_drift"):
        scene, refined = f"/lab/scenes/{name}", Path(tmp) / f"{name}-refined"
        tool("refine.py", scene, refined, "--conf", "100")
        for config, source in (("given", scene), ("refined", str(refined))):
            mesh = Path(tmp) / "mesh.ply"
            tool("fuse.py", source, mesh)
            r = evaluate.mesh(Scene(scene), str(mesh), 300000)
            record(study="icp", scene=name, config=config, f_5cm=r["f_5cm"], f_2cm=r["f_2cm"])
