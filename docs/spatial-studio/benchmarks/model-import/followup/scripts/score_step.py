#!/usr/bin/env python3
"""Score the meshes kept by `bench.py step` against closed-form references.

    score_step.py <work-dir> <results.jsonl>
"""

import json
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
work, results = Path(sys.argv[1]).resolve(), Path(sys.argv[2])
refs = work / "out/truth"
for spec in (HERE.parent / "fixtures/references").glob("*.json"):
    shutil.copy(spec, refs / spec.name)

fixtures = ["box-400x300x200", "cylinder-r100-h400", "sphere-r150", "torus-R200-r50",
            "plate-400x300x20-hole-r60", "fillet-400x300x200-r30"]
routes = [("occt-coarse", "model.glb", "gltf"), ("occt-default", "model.glb", "gltf"), ("occt-fine", "model.glb", "gltf"),
          ("freecad-default", "model.glb", "gltf"), ("occt-stl", "model.stl", "raw")]
with open(results, "w") as sink:
    for fixture in fixtures:
        for route, name, frame in routes:
            done = subprocess.run(
                ["docker", "run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL",
                 "--security-opt", "no-new-privileges", "--user", "65534:65534", "--cpus", "2", "--memory", "2g",
                 "--tmpfs", "/tmp", "-e", "OPENBLAS_NUM_THREADS=1",
                 "-v", f"{HERE}:/scripts:ro", "-v", f"{work}/out:/out:ro", "spatial-import-followup:analysis",
                 "python3", "-B", "/scripts/measure_fidelity.py", f"/out/bench/step/{fixture}.{route}/first/{name}",
                 f"/out/truth/{fixture}.json", "--frame", frame, "--samples", "3000"],
                capture_output=True, text=True, timeout=280,
            )
            line = done.stdout.strip().splitlines()[-1] if done.stdout.strip() else None
            record = {"fixture": fixture, "route": route, **(json.loads(line) if line else {"status": "scoring-failed", "error": done.stderr[-400:]})}
            sink.write(json.dumps(record) + "\n")
            sink.flush()
            if record["status"] == "scored":
                dev = max(record["output_to_reference_mm"]["max"], record["reference_to_output_mm"]["max"])
                print(f"{fixture:<26} {route:<16} tris {record['output_triangles_scored']:>7}  max dev {dev:9.4f} mm  "
                      f"bounds {record['max_bounds_error_mm']:8.4f} mm  vol {record.get('volume_error_pct', float('nan')):+9.4f} %  "
                      f"open {record['boundary_edges']:>5}  outward {record.get('outward_winding')}", flush=True)
            else:
                print(f"{fixture:<26} {route:<16} {record['status']} {record.get('error', '')}", flush=True)
