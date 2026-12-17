"""Estimate depth for the holes in a scene's sensor depth, without a network or from a model's output.

usage: holefill.py SCENE OUT --method nearest|harmonic|guided|model [--source DIR] [--max-hole PX] [--conf C]

OUT receives <frame id>.npy on the sensor grid, non-zero only where the sensor had no usable reading, and a
provenance.json declaring it inferred. It is meant for `fuse.py --fill OUT`.

  nearest   copy the nearest reading
  harmonic  solve Laplace's equation in inverse depth, which is exact for a hole in any plane
  guided    joint bilateral average of nearby inverse depths, weighted by similarity in the photo
  model     take the values from another depth folder (for example PromptDA's output) at the hole pixels

--max-hole leaves pixels farther than PX from any reading empty.
"""
import argparse
import json
import time
from pathlib import Path

import cv2
import numpy as np

import provenance
from scene import Scene, resample, scale_k


def nearest(inv, valid, _rgb):
    _, lab = cv2.distanceTransformWithLabels((~valid).astype(np.uint8), cv2.DIST_L2, 3, labelType=cv2.DIST_LABEL_PIXEL)
    values = np.zeros(lab.max() + 1, np.float32)
    values[lab[valid]] = inv[valid]
    return values[lab]


def harmonic(inv, valid, _rgb, iterations=150):
    levels = [(inv * valid, valid.astype(np.float32))]
    while min(levels[-1][0].shape) > 12:
        v, w = levels[-1]
        levels.append((cv2.pyrDown(v), cv2.pyrDown(w)))
    out = None
    for v, w in reversed(levels):
        known = w > 0.999 if out is not None else w > 1e-6
        value = v / np.maximum(w, 1e-6)
        if out is None:
            out = np.where(known, value, value[known].mean() if known.any() else 0).astype(np.float32)
        else:
            out = cv2.resize(out, (v.shape[1], v.shape[0]), interpolation=cv2.INTER_LINEAR)
        fixed = w > 0.999
        out[fixed] = value[fixed]
        for _ in range(iterations):
            p = np.pad(out, 1, mode="edge")
            out = np.where(fixed, out, (p[:-2, 1:-1] + p[2:, 1:-1] + p[1:-1, :-2] + p[1:-1, 2:]) / 4)
    return out


def guided(inv, valid, rgb, radius=6, sigma_colour=18.0, passes=3):
    lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
    out, known = np.where(valid, inv, 0).astype(np.float32), valid.copy()
    h, w = inv.shape
    pl = np.pad(lab, ((radius, radius), (radius, radius), (0, 0)), mode="edge")
    for _ in range(passes):
        if known.all():
            break
        pv, pk = np.pad(out, radius), np.pad(known, radius)
        num, den = np.zeros_like(out), np.zeros_like(out)
        for dy in range(-radius, radius + 1):
            for dx in range(-radius, radius + 1):
                ys, xs = slice(radius + dy, radius + dy + h), slice(radius + dx, radius + dx + w)
                k = pk[ys, xs]
                if not k.any():
                    continue
                d2 = ((pl[ys, xs] - lab) ** 2).sum(-1)
                weight = k * np.exp(-d2 / (2 * sigma_colour**2) - (dx * dx + dy * dy) / (2 * (radius / 2) ** 2))
                num += weight * pv[ys, xs]
                den += weight
        new = ~known & (den > 1e-4)
        out[new] = num[new] / den[new]
        known |= new
    return out


METHODS = dict(nearest=nearest, harmonic=harmonic, guided=guided)


def fill_frame(s, f, o):
    sensor = s.depth(f, min_conf=o.conf)
    valid = sensor > 0
    holes = ~valid
    if o.max_hole:
        holes &= cv2.distanceTransform(holes.astype(np.uint8), cv2.DIST_L2, 3) <= o.max_hole
    if o.method == "model":
        path = Path(o.source) / f"{f['id']}.npy"
        if not path.is_file():
            return None
        model = np.load(path).astype(np.float32)
        est = resample(model, scale_k(f["k"], f["wh"], model.shape[::-1]), f["depth_k"], sensor.shape[::-1])
    else:
        if valid.sum() < 16:
            return None
        rgb = resample(s.rgb(f), f["k"], f["depth_k"], sensor.shape[::-1], cv2.INTER_LINEAR)
        inv = METHODS[o.method](np.where(valid, 1 / np.maximum(sensor, 1e-3), 0).astype(np.float32), valid, rgb)
        est = np.where(inv > 1e-3, 1 / np.maximum(inv, 1e-3), 0)
    return np.where(holes & np.isfinite(est) & (est > 0), est, 0).astype(np.float32)


if __name__ == "__main__":
    a = argparse.ArgumentParser()
    a.add_argument("scene")
    a.add_argument("out", type=Path)
    a.add_argument("--method", choices=[*METHODS, "model"], required=True)
    a.add_argument("--source", type=Path)
    a.add_argument("--max-hole", type=float, default=0)
    a.add_argument("--conf", type=int, default=128)
    o = a.parse_args()
    if (o.method == "model") != bool(o.source):
        a.error("--source goes with --method model")
    s = Scene(o.scene)
    provenance.declare(o.out, "inferred", "sensor", method=o.method, max_hole=o.max_hole)
    done, skipped, t0, c0 = 0, 0, time.time(), time.process_time()
    for f in s.frames:
        out = fill_frame(s, f, o) if f.get("depth") else None
        if out is None:
            skipped += 1
            continue
        np.save(o.out / f"{f['id']}.npy", out)
        done += 1
    print(json.dumps(dict(method=o.method, frames=done, skipped=skipped, wall_s=round(time.time() - t0, 2),
                          cpu_s_per_frame=round((time.process_time() - c0) / max(done, 1), 4))))
