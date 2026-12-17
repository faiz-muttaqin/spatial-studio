"""Convert the GGML tool's PFM depth maps to the .npy layout of the other engines.

usage: pfm2npy.py DIR [--align SCENE]   --align scales each map to the sensor depth by the median ratio, for
models whose depth has no metric scale; the scale is then the sensor's, not the model's.
"""
import argparse
from pathlib import Path

import numpy as np

import provenance
from scene import Scene, resample, scale_k

a = argparse.ArgumentParser()
a.add_argument("dir", type=Path)
a.add_argument("--align")
o = a.parse_args()
frames = {f["id"]: f for f in Scene(o.align).frames} if o.align else {}
provenance.declare(o.dir, "inferred", "rgb", engine="depth-anything.cpp")
for p in o.dir.glob("*.pfm"):
    with open(p, "rb") as f:
        f.readline()
        w, h = map(int, f.readline().split())
        scale = float(f.readline())
        d = np.frombuffer(f.read(), "<f4" if scale < 0 else ">f4").reshape(h, w)[::-1].astype(np.float32)
    if p.stem in frames:
        s, f = Scene(o.align), frames[p.stem]
        ref = resample(s.depth(f, min_conf=128), f["depth_k"], scale_k(f["k"], f["wh"], (w, h)), (w, h))
        ok = (ref > 0) & (d > 0)
        d = d * np.median(ref[ok] / d[ok])
    np.save(p.with_suffix(".npy"), d.astype(np.float32))
