"""Keep measured depth where it exists and take a model's depth only in the holes.

usage: merge_depth.py MEASURED_DIR MODEL_DIR OUT_DIR
Each hole-filling map is first scaled to the measured one by the median ratio of the pixels both have. A
<frame>.inferred.png mask marks the model's pixels, so inferred surface is never passed on as measured.
"""
import sys
from pathlib import Path

import cv2
import numpy as np

measured, model, out = map(Path, sys.argv[1:4])
out.mkdir(parents=True, exist_ok=True)
share = []
for p in measured.glob("*.npy"):
    m, d = np.load(p), np.load(model / p.name)
    m = cv2.resize(m, d.shape[::-1], interpolation=cv2.INTER_NEAREST)
    ok = (m > 0) & (d > 0)
    if ok.sum() > 100:
        d = d * np.median(m[ok] / d[ok])
    hole = m <= 0
    share.append(hole.mean())
    np.save(out / p.name, np.where(hole, d, m).astype(np.float32))
    cv2.imwrite(str(out / f"{p.stem}.inferred.png"), hole.astype(np.uint8) * 255)
print(f'{{"frames": {len(share)}, "inferred_share": {np.mean(share):.3f}}}')
