"""Score a mesh/cloud or per-frame depth against reference depth, without any scale or pose fit.

usage: evaluate.py mesh SCENE MESH [--samples N]   |   evaluate.py depth SCENE DIR|sensor [--on-sensor] [--frames N] [--depth-scale S]

--on-sensor scores only pixels where the sensor had a reading, so a hole-filling engine is compared on equal terms.

Mesh scores use only space the reference observed: reference points come from the reference depth of
every keyframe, and a predicted point counts only if it projects into at least one reference pixel and
is not hidden well behind the reference surface there in all of them. Points in front of the reference
(floaters) always count against accuracy.
"""
import argparse
import json

import numpy as np
import open3d as o3d
from scipy.spatial import cKDTree

from scene import Scene, backproject, project, resample


def reference(s, voxel=0.01, stride=3):
    pts = np.concatenate([backproject(s.depth(f, "gt", max_depth=5.0), f["gt_k"],
                                      f.get("true_pose") or f["pose"], stride) for f in s.frames])
    pc = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(pts)).voxel_down_sample(voxel)
    return np.asarray(pc.points)


def observed(s, pts, behind=0.15):
    keep = np.zeros(len(pts), bool)
    for f in s.frames:
        g = s.depth(f, "gt", max_depth=5.0)
        u, v, z = project(pts, f["gt_k"], np.array(f.get("true_pose") or f["pose"]))
        ui, vi = np.round(u).astype(int), np.round(v).astype(int)
        ok = (z > 0.1) & (ui >= 0) & (vi >= 0) & (ui < g.shape[1]) & (vi < g.shape[0])
        ref = np.zeros(len(pts))
        ref[ok] = g[vi[ok], ui[ok]]
        keep |= (ref > 0) & (z < ref + behind)
    return keep


def room_dims(pts, up):
    """Distance between the outermost dense parallel planes on each Manhattan axis."""
    up = np.asarray(up, float)
    e1 = np.cross(up, [1, 0, 0] if abs(up[0]) < .9 else [0, 1, 0])
    e1 /= np.linalg.norm(e1)
    e2 = np.cross(up, e1)
    best = None
    for th in np.radians(np.arange(0, 90, 0.5)):
        a, b = np.cos(th) * e1 + np.sin(th) * e2, -np.sin(th) * e1 + np.cos(th) * e2
        s = sum((np.histogram(pts @ x, np.arange(-12, 12, .03))[0].astype(float) ** 2).sum() for x in (a, b))
        if best is None or s > best[0]:
            best = (s, a, b)
    out = {}
    for name, ax in (("height", up), ("a", best[1]), ("b", best[2])):
        q = pts @ ax
        h, e = np.histogram(q, np.arange(q.min() - .05, q.max() + .05, .02))
        h = np.convolve(h, np.ones(3), "same")
        peaks = np.where(h > 0.25 * np.partition(h, -3)[-3])[0]
        lo, hi = e[peaks[0]] + .01, e[peaks[-1]] + .01
        edge = [np.median(q[np.abs(q - x) < .06]) for x in (lo, hi)]
        out[name] = float(edge[1] - edge[0])
    return out


def mesh(s, path, samples):
    m = o3d.io.read_triangle_mesh(path)
    o3d.utility.random.seed(0)
    if len(m.triangles):
        p = np.asarray(m.sample_points_uniformly(samples).points)
    else:
        p = np.asarray(o3d.io.read_point_cloud(path).points)
        if len(p) > samples:
            p = p[np.random.default_rng(0).choice(len(p), samples, False)]
    if len(p) == 0:
        return dict(status="empty")
    ref = reference(s)
    keep = observed(s, p)
    q = p[keep]
    acc = cKDTree(ref).query(q, workers=2)[0] if len(q) else np.array([np.inf])
    comp = cKDTree(p).query(ref, workers=2)[0]
    out = dict(acc_mean=acc.mean(), acc_median=np.median(acc), acc_p90=np.percentile(acc, 90),
               comp_mean=comp.mean(), comp_median=np.median(comp), chamfer=(acc.mean() + comp.mean()) / 2,
               unobserved_share=1 - keep.mean(), triangles=len(m.triangles))
    for t in (0.02, 0.05, 0.10):
        pr, rc = (acc < t).mean(), (comp < t).mean()
        out[f"precision_{int(t*100)}cm"], out[f"completeness_{int(t*100)}cm"] = pr, rc
        out[f"f_{int(t*100)}cm"] = 2 * pr * rc / max(pr + rc, 1e-9)
    if s.meta.get("dims"):
        d = room_dims(p, s.meta["up"])
        t = s.meta["dims"]
        ab = min(([d["a"], d["b"]], [d["b"], d["a"]]), key=lambda x: abs(x[0] - t["width"]) + abs(x[1] - t["length"]))
        out |= dict(dim_width=ab[0] - t["width"], dim_length=ab[1] - t["length"], dim_height=d["height"] - t["height"])
    return {k: round(float(v), 5) for k, v in out.items()}


def depth(s, source, on_sensor=False, scale=1.0):
    rows = []
    for f in s.frames:
        g, k = s.depth(f, "gt", max_depth=8.0), f["gt_k"]
        if source == "sensor":
            d, dk = s.depth(f), f["depth_k"]
        else:
            try:
                d = np.load(f"{source}/{f['id']}.npy")
            except FileNotFoundError:
                continue
            sx, sy = d.shape[1] / f["wh"][0], d.shape[0] / f["wh"][1]
            dk = [f["k"][0] * sx, f["k"][1] * sy, (f["k"][2] + .5) * sx - .5, (f["k"][3] + .5) * sy - .5]
        if on_sensor:
            g = np.where(resample(s.depth(f), f["depth_k"], k, g.shape[::-1]) > 0, g, 0)
        d = d * scale
        v, u = np.where(g > 0)
        z = g[v, u]
        ui = np.round((u - k[2]) / k[0] * dk[0] + dk[2]).astype(int)
        vi = np.round((v - k[3]) / k[1] * dk[1] + dk[3]).astype(int)
        ok = (ui >= 0) & (vi >= 0) & (ui < d.shape[1]) & (vi < d.shape[0])
        p = np.where(ok, d[np.clip(vi, 0, d.shape[0] - 1), np.clip(ui, 0, d.shape[1] - 1)], 0)
        ok &= np.isfinite(p) & (p > 0)
        if ok.sum() < 100:
            rows.append([np.nan] * 5 + [ok.mean(), np.nan])
            continue
        e, r = np.abs(p[ok] - z[ok]), p[ok] / z[ok]
        rows.append([e.mean(), np.sqrt((e**2).mean()), (e / z[ok]).mean(), np.median(e),
                     (np.maximum(r, 1 / r) < 1.05).mean(), ok.mean(), np.median(r) - 1])
    if not rows:
        raise SystemExit(f"no depth maps for any frame of {s.name} in {source}")
    m = np.nanmean(np.array(rows), 0)
    spread = np.nanstd(np.array(rows)[:, 6])
    names = ["mae", "rmse", "absrel", "median_ae", "within_5pct", "coverage", "scale_error"]
    return dict(frames=len(rows), **{n: round(float(x), 5) for n, x in zip(names, m)}, scale_spread=round(float(spread), 5))


if __name__ == "__main__":
    a = argparse.ArgumentParser()
    a.add_argument("mode", choices=["mesh", "depth"])
    a.add_argument("scene")
    a.add_argument("target")
    a.add_argument("--samples", type=int, default=300000)
    a.add_argument("--on-sensor", action="store_true")
    a.add_argument("--frames", type=int, default=0)
    a.add_argument("--depth-scale", type=float, default=1.0)
    o = a.parse_args()
    s = Scene(o.scene).subset(o.frames)
    print(json.dumps(mesh(s, o.target, o.samples) if o.mode == "mesh" else depth(s, o.target, o.on_sensor, o.depth_scale)))
