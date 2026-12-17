"""Compare hole-filling methods on the ARCore-like scans, each through the same fusion.

usage: study_holefill.py OUT.jsonl SPLIT CONFIG...
SPLIT is tuning or held-out. A CONFIG is one of
  none                 measured depth only
  promptda-everywhere  fuse PromptDA's depth in place of the sensor's (all surface inferred)
  METHOD:GATE          measured fusion, then holefill.py METHOD as --fill; METHOD may also be promptda
                       (PromptDA's values at the hole pixels); GATE is --max-hole in pixels, 0 for no limit
PromptDA depth is read from /lab/runs/depth/arc_<home>__pda, so it has to exist already.
"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import evaluate
import provenance
from scene import Scene

BENCH = Path(__file__).resolve().parent
HOMES = {"tuning": ["48458489"], "held-out": ["45261179", "42898818", "48018367"]}


def tool(script, *args):
    r = subprocess.run([sys.executable, str(BENCH / script), *map(str, args)], capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError(f"{script} {' '.join(map(str, args))}\n{r.stdout[-400:]}\n{r.stderr[-800:]}")
    return json.loads(r.stdout.strip().splitlines()[-1])


out, split, configs = sys.argv[1], sys.argv[2], sys.argv[3:]
for home in HOMES[split]:
    scene = Path(f"/lab/scenes/arc_{home}")
    model = Path(f"/lab/runs/depth/arc_{home}__pda")
    provenance.declare(model, "inferred", "rgb", engine="promptda-small")
    for config in configs:
        row = dict(split=split, home=home, config=config)
        with tempfile.TemporaryDirectory() as tmp:
            mesh, fill = Path(tmp) / "mesh.ply", Path(tmp) / "fill"
            try:
                if config == "none":
                    fused = tool("fuse.py", scene, mesh)
                elif config == "promptda-everywhere":
                    fused = tool("fuse.py", scene, mesh, "--depth", model)
                else:
                    method, gate = config.split(":")
                    how = ["--method", "model", "--source", model] if method == "promptda" else ["--method", method]
                    filled = tool("holefill.py", scene, fill, *how, "--max-hole", gate)
                    if method != "promptda":
                        row["fill_cpu_s_per_frame"] = filled["cpu_s_per_frame"]
                    d = evaluate.depth(Scene(scene), str(fill))
                    row |= dict(hole_mae=d["mae"], hole_pixels_filled=d["coverage_all_frames"])
                    fused = tool("fuse.py", scene, mesh, "--fill", fill)
                row |= evaluate.mesh(Scene(scene), str(mesh), 300000, Scene(scene))
                row["frames_used"] = fused["frames"]
            except Exception as e:  # a failed configuration is a result; record it and go on
                row["error"] = str(e)[-600:]
        with open(out, "a") as f:
            f.write(json.dumps(row) + "\n")
        print(home, config, {k: row.get(k) for k in ("f_5cm", "precision_5cm", "completeness_5cm", "free_space_share", "hole_mae", "error") if row.get(k) is not None}, flush=True)
