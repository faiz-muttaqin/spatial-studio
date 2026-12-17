"""Run depth-anything.cpp (GGML) over a folder of frames; standard library only, for the plain C++ image.

usage: ggml_run.py CLI MODEL.gguf IMAGE_DIR OUT [--limit N] [--threads N] [--repeat N]
One process per frame, as a job queue would run it, so wall time includes the model load. With --repeat above 1 the tool only
benchmarks itself and writes no depth map.
"""
import argparse
import json
import re
import subprocess
import time
from pathlib import Path

a = argparse.ArgumentParser()
a.add_argument("cli")
a.add_argument("model")
a.add_argument("images", type=Path)
a.add_argument("out", type=Path)
a.add_argument("--limit", type=int, default=0)
a.add_argument("--threads", type=int, default=3)
a.add_argument("--repeat", type=int, default=1)
o = a.parse_args()
o.out.mkdir(parents=True, exist_ok=True)
files = sorted(o.images.glob("*.png"), key=lambda p: int(p.stem))
if o.limit:
    files = [files[round(i * (len(files) - 1) / (o.limit - 1))] for i in range(o.limit)]
took, note = [], ""
for f in files:
    t = time.time()
    r = subprocess.run([o.cli, "depth", "--model", o.model, "--input", str(f), "--pfm", str(o.out / f"{f.stem}.pfm"), "--threads", str(o.threads),
                        *(["--repeat", str(o.repeat)] if o.repeat > 1 else [])], capture_output=True, text=True)
    took.append(time.time() - t)
    if r.returncode or (o.repeat == 1 and not (o.out / f"{f.stem}.pfm").exists()):
        raise SystemExit(f"{f.name}: {r.stdout}{r.stderr}"[-500:])
    note = (r.stdout + r.stderr).strip()
ms = re.findall(r"([\d.]+)\s*ms", note)
took.sort()
print(json.dumps(dict(frames=len(files), per_frame_s=round(took[len(took) // 2], 3), tool_ms=ms[:4], note=note[-200:])))
