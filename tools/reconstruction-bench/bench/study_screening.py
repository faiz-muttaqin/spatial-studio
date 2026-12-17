"""Every learned depth engine that runs in the PyTorch image, on the tuning home, timed and scored against the laser.

usage: study_screening.py OUT.jsonl      (models image; needs ark_48458489, arc_48458489 and all weights)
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

A, B = "ark_48458489", "arc_48458489"
ma = lambda inputs: ["--size", "392", "--dtype", "bf16", "--inputs", inputs]  # noqa: E731
RUNS = [  # scene, name, engine, weights, frames, extra arguments
    (A, "promptda-small 350", "promptda", "pda-vits", 8, ["--size", "350"]),
    (A, "promptda-small 504", "promptda", "pda-vits", 8, ["--size", "504"]),
    (A, "promptda-small 756", "promptda", "pda-vits", 8, ["--size", "756"]),
    (A, "promptda-small bf16, 4 frames", "promptda", "pda-vits", 4, ["--dtype", "bf16"]),
    (A, "promptda-small bf16, 6 frames", "promptda", "pda-vits", 6, ["--dtype", "bf16"]),
    (A, "da3-small rgb+k+pose", "da3", "da3-small", 8, ["--inputs", "rgb,k,pose"]),
    (A, "da3-base rgb+k+pose", "da3", "da3-base", 8, ["--inputs", "rgb,k,pose"]),
    (A, "da3-metric-large 350", "da3metric", "da3metric-large", 4, ["--size", "350"]),
    (A, "lingbot-v05", "lingbot", "lingbot-v05", 4, ["--level", "0"]),
    (A, "lingbot-dc", "lingbot", "lingbot-dc", 4, ["--level", "0"]),
    (A, "mapanything rgb", "mapanything", "mapanything-apache-v1", 6, ma("rgb")),
    (A, "mapanything rgb+k", "mapanything", "mapanything-apache-v1", 6, ma("rgb,k")),
    (A, "mapanything rgb+k+pose", "mapanything", "mapanything-apache-v1", 6, ma("rgb,k,pose")),
    (A, "mapanything rgb+k+depth", "mapanything", "mapanything-apache-v1", 6, ma("rgb,k,depth")),
    (A, "mapanything rgb+k+pose+depth", "mapanything", "mapanything-apache-v1", 6, ma("rgb,k,pose,depth")),
    (B, "mapanything rgb+k+pose+depth", "mapanything", "mapanything-apache-v1", 6, ma("rgb,k,pose,depth")),
    (B, "lingbot-v05", "lingbot", "lingbot-v05", 4, ["--level", "0"]),
]


def record(**row):
    with open(out, "a") as f:
        f.write(json.dumps(row) + "\n")
    print(row, flush=True)


for scene, name, engine, weights, frames, extra in RUNS:
    row = dict(scene=scene, config=name)
    with tempfile.TemporaryDirectory() as tmp:
        t0 = time.time()
        r = subprocess.run([sys.executable, str(BENCH / "models.py"), engine, f"/lab/scenes/{scene}", tmp, "--weights", f"/lab/weights/{weights}",
                            "--frames", str(frames), *extra], capture_output=True, text=True)
        if r.returncode:
            record(**row, error=(r.stdout + r.stderr)[-600:])
            continue
        stats = json.loads(r.stdout.strip().splitlines()[-1])
        d = evaluate.depth(Scene(f"/lab/scenes/{scene}").subset(frames), tmp)
        record(**row, frames=d["frames"], mae=d["mae"], scale_error=d["scale_error"], coverage=d["coverage"],
               wall_s=round(time.time() - t0, 1), load_s=stats["load_s"], seconds_per_frame=round(stats["infer_s"] / max(stats["frames"], 1), 2))
for scene in (A, B):
    for frames in (40, 8, 6, 4) if scene == A else (40,):
        d = evaluate.depth(Scene(f"/lab/scenes/{scene}").subset(frames), "sensor")
        record(scene=scene, config=f"sensor as recorded, {frames} frames", frames=d["frames"], mae=d["mae"], scale_error=d["scale_error"], coverage=d["coverage"])
d = evaluate.depth(Scene(f"/lab/scenes/{A}"), "sensor", scale=1.0174)
record(scene=A, config="sensor x1.0174, 40 frames", frames=d["frames"], mae=d["mae"], scale_error=d["scale_error"], coverage=d["coverage"])
