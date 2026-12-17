"""Make ARCore-like sensor depth for a real scene: 160 px wide, larger correlated errors, holes, rated confidence.

usage: degrade.py SCENE OUT_SCENE [--from gt|sensor] [--noise REL] [--bias REL] [--holes SHARE] [--seed S]
This is an assumed error model, not a phone recording. By default it starts from the reference depth, so the result
shares nothing with the iPad sensor whose data some depth models were trained on. `--from sensor` starts from the
scan's own depth instead, for frames that have no reference.
"""
import argparse
import json
from pathlib import Path

import cv2
import numpy as np

from scene import Scene, resample, scale_k, write_depth

a = argparse.ArgumentParser()
a.add_argument("scene")
a.add_argument("out", type=Path)
a.add_argument("--from", dest="source", choices=["gt", "sensor"], default="gt")
a.add_argument("--noise", type=float, default=0.04, help="correlated range error at 3 m, as a share of distance")
a.add_argument("--bias", type=float, default=0.0)
a.add_argument("--holes", type=float, default=0.25)
a.add_argument("--seed", type=int, default=7)
o = a.parse_args()
rng = np.random.default_rng(o.seed)
s = Scene(o.scene)
for sub in ("rgb", "gt") if o.source == "gt" else ("rgb",):
    o.out.mkdir(parents=True, exist_ok=True)
    if not (o.out / sub).exists():
        (o.out / sub).symlink_to(Path("..") / s.dir.name / sub)
(o.out / "conf").mkdir(exist_ok=True)


def field(shape, sigma):
    n = cv2.GaussianBlur(rng.normal(size=shape), (0, 0), sigma)
    return n / n.std()


for f in s.frames:
    if o.source == "gt":
        g, k = s.depth(f, "gt"), f["gt_k"]
    else:
        k = f["k"]
        g = resample(s.depth(f), f["depth_k"], k, tuple(f["wh"]))
    wh = (160, round(160 * f["wh"][1] / f["wh"][0]))
    dk = scale_k(k, f["wh"], wh)
    d = cv2.GaussianBlur(resample(g, k, dk, wh), (3, 3), 0)  # depth-from-motion smears edges
    valid = resample(g, k, dk, wh) > 0
    shape = d.shape
    sigma = o.noise * d * np.maximum(d, .5) / 3 + .005
    gray = cv2.resize(cv2.cvtColor(s.rgb(f), cv2.COLOR_RGB2GRAY), wh, interpolation=cv2.INTER_AREA).astype(np.float32)
    texture = cv2.GaussianBlur(np.abs(cv2.Laplacian(gray, cv2.CV_32F)), (0, 0), 4)
    weak = texture < np.quantile(texture, .4)  # low-texture surfaces are where motion depth fails
    sigma = np.where(weak, 2 * sigma, sigma)
    d = d * (1 + o.bias) + sigma * (.8 * field(shape, 8) + .6 * field(shape, 1.5))
    conf = np.clip(255 * np.exp(-sigma / .12) + rng.normal(0, 25, shape), 1, 255)
    hole = field(shape, 5) + .8 * weak
    d[~valid | (hole > np.quantile(hole, 1 - o.holes)) | (d < .2)] = 0
    conf[d == 0] = 0
    write_depth(o.out / "depth" / f"{f['id']}.png", d)
    cv2.imwrite(str(o.out / "conf" / f"{f['id']}.png"), conf.astype(np.uint8))
    f.update(depth=f"depth/{f['id']}.png", conf=f"conf/{f['id']}.png", depth_k=dk, depth_wh=list(wh), depth_provenance="measured")
(o.out / "scene.json").write_text(json.dumps(dict(s.meta, name=o.out.name, degraded={k_: v for k_, v in vars(o).items() if k_ != "out"})))
print(o.out.name, len(s.frames), "frames")
