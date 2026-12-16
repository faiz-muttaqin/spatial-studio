#!/usr/bin/env python3
"""Score the GLBs kept by `bench.py dwg` against the AutoCAD ground-truth solids.

    score_dwg.py <work-dir> <results.jsonl>

Needs <work-dir>/out/truth/ from acis_truth.py plus the JSON files in ../fixtures/references/.
"""

import json
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
work, results = Path(sys.argv[1]).resolve(), Path(sys.argv[2])
for spec in (HERE.parent / "fixtures/references").glob("*.json"):
    shutil.copy(spec, work / "out/truth" / spec.name)

# acadrust moves $INSBASE to the origin; TS1 is the only scored drawing where it is not zero.
TS1_INSBASE_MM = "553.7757556457315,1428.227813592254,0"
fixtures = [
    ("ts1-2000", "ts1.json", "TS1"),
    ("cone-2000", "cone.json", "Cone"),
    ("example-2000", "example.json", "example_2000"),
    ("example-2018", "example.json", "example_2018"),
]
with open(results, "w") as sink:
    for fixture, reference, stem in fixtures:
        for route in ["acadrust-direct", "ocs-step-occt", "ocs-stl-three", "dwg-rs-direct"]:
            name = f"{stem}.glb" if route == "acadrust-direct" else "model.glb"
            offset = TS1_INSBASE_MM if (fixture, route) == ("ts1-2000", "acadrust-direct") else "0,0,0"
            done = subprocess.run(
                ["docker", "run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL",
                 "--security-opt", "no-new-privileges", "--user", "65534:65534", "--cpus", "2", "--memory", "2g",
                 "--tmpfs", "/tmp", "-e", "OPENBLAS_NUM_THREADS=1",
                 "-v", f"{HERE}:/scripts:ro", "-v", f"{work}/out:/out:ro", "spatial-import-followup:analysis",
                 "python3", "-B", "/scripts/measure_fidelity.py",
                 f"/out/bench/dwg/{fixture}.{route}/first/{name}", f"/out/truth/{reference}",
                 "--frame", "gltf", "--offset-mm", offset, "--samples", "5000"],
                capture_output=True, text=True, timeout=240,
            )
            line = done.stdout.strip().splitlines()[-1] if done.stdout.strip() else None
            record = {"fixture": fixture, "route": route, **(json.loads(line) if line else {"status": "scoring-failed", "error": done.stderr[-400:]})}
            sink.write(json.dumps(record) + "\n")
            if record["status"] == "scored":
                dev = max(record["output_to_reference_mm"]["max"], record["reference_to_output_mm"]["max"])
                print(f"{fixture:<13} {route:<16} tris {record['output_triangles_scored']:>5}  max dev {dev:9.4f} mm  "
                      f"bounds {record['max_bounds_error_mm']:9.4f} mm  vol {record.get('volume_error_pct', float('nan')):+9.4f} %  "
                      f"open edges {record['boundary_edges']:>3}  outward {record.get('outward_winding')}")
            else:
                print(f"{fixture:<13} {route:<16} {record['status']} {record.get('error', '')}")
