"""PromptDA-small on ONNX Runtime, without PyTorch.

usage: onnx_depth.py SCENE OUT MODEL.onnx [--threads N]
MODEL.onnx comes from `runtimes.py ... export`; it has a fixed 504x378 input, so it takes 4:3 scans. OUT receives
<frame id>.npy on the RGB grid and a provenance.json declaring the depth inferred.
"""
import argparse
import json
import time
from pathlib import Path

import cv2
import numpy as np
import onnxruntime as ort

import provenance
from scene import Scene, fill, sensor_on_rgb

W, H, PW, PH = 504, 378, 256, 192

a = argparse.ArgumentParser()
a.add_argument("scene")
a.add_argument("out", type=Path)
a.add_argument("model")
a.add_argument("--threads", type=int, default=3)
o = a.parse_args()
t0 = time.time()
opt = ort.SessionOptions()
opt.intra_op_num_threads = o.threads
session = ort.InferenceSession(o.model, opt, providers=["CPUExecutionProvider"])
loaded = time.time()
provenance.declare(o.out, "inferred", "rgb", engine=f"promptda-small/onnxruntime {ort.__version__}", model=Path(o.model).name)
done = missing = 0
scene = Scene(o.scene)
for f in scene.frames:
    if abs(f["wh"][0] / f["wh"][1] - W / H) > 0.02:
        raise SystemExit(f"frame {f['id']} is {f['wh'][0]}x{f['wh'][1]}; this model takes 4:3 frames")
    prompt = fill(sensor_on_rgb(scene, f, (PW, PH), 0)[0]) if f.get("depth") else None
    if prompt is None:
        missing += 1
        continue
    lo, hi = prompt.min(), prompt.max()
    image = cv2.resize(scene.rgb(f), (W, H), interpolation=cv2.INTER_AREA).astype(np.float32).transpose(2, 0, 1)[None] / 255
    d = session.run(None, {"image": image, "prompt": ((prompt - lo) / max(hi - lo, 1e-6)).astype(np.float32)[None, None]})[0]
    np.save(o.out / f"{f['id']}.npy", np.squeeze(d).astype(np.float32) * (hi - lo) + lo)
    done += 1
print(json.dumps(dict(frames=done, missing=missing, load_s=round(loaded - t0, 2), infer_s=round(time.time() - loaded, 2))))
