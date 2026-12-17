"""Score a mesh/cloud or per-frame depth against reference depth, without any scale or pose fit.

usage: evaluate.py mesh SCENE MESH [--samples N] [--input SCENE]
       evaluate.py depth SCENE DIR|sensor [--on-sensor] [--frames N] [--depth-scale S]

Mesh scores use only space the reference observed: reference points come from the reference depth of
every keyframe, and a predicted point counts towards precision only if it projects into at least one reference
pixel and is not hidden well behind the reference surface there in all of them. Because precision cannot see
surface behind a wall, three scores are reported beside it:

  unobserved_share      reconstructed surface no reference view can confirm or refute
  free_space_share      reconstructed surface more than 10 cm in front of what a reference camera measured
  outside_room_share    reconstructed surface more than 10 cm outside the real walls, floor or ceiling
                        (only for scenes that declare their outline and height)

`coverage_5cm` renders the mesh into the reference cameras and counts reference pixels it explains within 5 cm.
With --input, `reference_unseen_share` is the share of reference surface that no input depth frame observed,
which is the part of incompleteness no reconstruction method could have avoided.

Depth mode reports the frames it could not score. `--on-sensor` scores only pixels where the sensor had a
reading, so a hole-filling engine is compared on equal terms.
"""
import argparse
import json

import cv2
import numpy as np
import open3d as o3d
from scipy.spatial import cKDTree

import provenance as prov
from scene import Scene, backproject, project, resample


def reference_pose(f):
    return np.array(f.get("true_pose") or f["pose"])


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


def free_space(s, pts, margin=0.10):
    """True where a point floats in front of measured reference depth. Judged against the nearest reference
    depth in a 5x5 window, so a point beside a foreground edge is not called free space."""
    bad = np.zeros(len(pts), bool)
    for f in s.frames:
        g = s.depth(f, "gt", max_depth=5.0)
        near = cv2.erode(np.where(g > 0, g, 1e3).astype(np.float32), np.ones((5, 5), np.uint8))
        u, v, z = project(pts, f["gt_k"], reference_pose(f))
        ui, vi = np.round(u).astype(int), np.round(v).astype(int)
        ok = (z > 0.1) & (ui >= 0) & (vi >= 0) & (ui < g.shape[1]) & (vi < g.shape[0])
        idx = np.where(ok)[0]
        ref, has = near[vi[idx], ui[idx]], g[vi[idx], ui[idx]] > 0
        bad[idx[has & (z[idx] < ref - margin - 0.02 * ref)]] = True
    return bad


def coverage(s, m, tol=0.05, stride=4):
    """Share of valid reference pixels where the mesh, seen from the reference camera, is within `tol`."""
    if not len(m.triangles):
        return 0.0
    solid = o3d.t.geometry.RaycastingScene()
    solid.add_triangles(o3d.t.geometry.TriangleMesh.from_legacy(m))
    hit = valid = 0
    for f in s.frames:
        g = s.depth(f, "gt", max_depth=5.0)[::stride, ::stride]
        k, c = f["gt_k"], reference_pose(f)
        v, u = np.mgrid[0 : g.shape[0], 0 : g.shape[1]] * stride
        dirs = np.stack([(u - k[2]) / k[0], (v - k[3]) / k[1], np.ones(u.shape)], -1) @ c[:3, :3].T
        rays = np.concatenate([np.broadcast_to(c[:3, 3], dirs.shape), dirs], -1).astype(np.float32)
        t = solid.cast_rays(o3d.core.Tensor(rays))["t_hit"].numpy()
        ok = g > 0
        valid += int(ok.sum())
        hit += int((np.abs(t[ok] - g[ok]) < tol).sum())
    return hit / max(valid, 1)


def outside_room(pts, outline, height, margin=0.10):
    poly = np.asarray(outline, float)
    x, z = pts[:, 0], pts[:, 2]
    inside, dist = np.zeros(len(pts), bool), np.full(len(pts), np.inf)
    for a_, b_ in zip(poly, np.roll(poly, -1, 0)):
        crosses = (a_[1] > z) != (b_[1] > z)
        with np.errstate(divide="ignore", invalid="ignore"):
            inside ^= crosses & (x < (b_[0] - a_[0]) * (z - a_[1]) / (b_[1] - a_[1]) + a_[0])
        e = b_ - a_
        t = np.clip(((x - a_[0]) * e[0] + (z - a_[1]) * e[1]) / (e @ e), 0, 1)
        dist = np.minimum(dist, np.hypot(x - a_[0] - t * e[0], z - a_[1] - t * e[1]))
    return (~inside & (dist > margin)) | (pts[:, 1] < -margin) | (pts[:, 1] > height + margin)


def unseen_by_input(inp, ref, tol=0.10):
    seen = np.zeros(len(ref), bool)
    for f in inp.frames:
        if not f.get("depth") or f.get("pose") is None or not (inp.dir / f["depth"]).is_file():
            continue
        d = inp.depth(f)
        u, v, z = project(ref, f["depth_k"], np.array(f.get("true_pose") or f["pose"]))
        ui, vi = np.round(u).astype(int), np.round(v).astype(int)
        ok = (z > 0.1) & (ui >= 0) & (vi >= 0) & (ui < d.shape[1]) & (vi < d.shape[0])
        idx = np.where(ok)[0]
        got = d[vi[idx], ui[idx]]
        seen[idx[(got > 0) & (np.abs(got - z[idx]) < tol + 0.03 * z[idx])]] = True
    return 1 - seen.mean()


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


def sample(m, n):
    o3d.utility.random.seed(0)
    return np.asarray(m.sample_points_uniformly(n).points)


def mesh(s, path, samples, inp=None):
    m = o3d.io.read_triangle_mesh(path)
    o3d.utility.random.seed(0)
    if len(m.triangles):
        p = sample(m, samples)
    else:
        p = np.asarray(o3d.io.read_point_cloud(path).points)
        if len(p) > samples:
            p = p[np.random.default_rng(0).choice(len(p), samples, False)]
    if len(p) == 0:
        return dict(status="empty", reference_frames=len(s.frames))
    ref = reference(s)
    keep = observed(s, p)
    q = p[keep]
    tree = cKDTree(ref)
    acc = tree.query(q, workers=2)[0] if len(q) else np.array([np.inf])
    comp = cKDTree(p).query(ref, workers=2)[0]
    out = dict(acc_mean=acc.mean(), acc_median=np.median(acc), acc_p90=np.percentile(acc, 90),
               comp_mean=comp.mean(), comp_median=np.median(comp), chamfer=(acc.mean() + comp.mean()) / 2,
               unobserved_share=1 - keep.mean(), triangles=len(m.triangles))
    for t in (0.02, 0.05, 0.10):
        pr, rc = (acc < t).mean(), (comp < t).mean()
        out[f"precision_{int(t*100)}cm"], out[f"completeness_{int(t*100)}cm"] = pr, rc
        out[f"f_{int(t*100)}cm"] = 2 * pr * rc / max(pr + rc, 1e-9)
    out["free_space_share"] = free_space(s, p).mean()
    out["coverage_5cm"] = coverage(s, m)
    out["area_m2"] = m.get_surface_area() if len(m.triangles) else 0.0
    if inp is not None:
        out["reference_unseen_share"] = unseen_by_input(inp, ref)
    if s.meta.get("outline"):
        out["outside_room_share"] = outside_room(p, s.meta["outline"], s.meta["dims"]["height"]).mean()
    if s.meta.get("dims"):
        d = room_dims(p, s.meta["up"])
        t = s.meta["dims"]
        ab = min(([d["a"], d["b"]], [d["b"], d["a"]]), key=lambda x: abs(x[0] - t["width"]) + abs(x[1] - t["length"]))
        out |= dict(dim_width=ab[0] - t["width"], dim_length=ab[1] - t["length"], dim_height=d["height"] - t["height"])
    out = {k: round(float(v), 5) for k, v in out.items()}
    if len(m.triangles) and prov.faces_path(path).exists():
        labels = prov.load_faces(path, len(m.triangles))
        classes = prov.summary(np.asarray(m.vertices), np.asarray(m.triangles), labels)
        for value, name in enumerate(prov.NAMES):
            if name not in classes:
                continue
            part = o3d.geometry.TriangleMesh(m)
            part.remove_triangles_by_mask(labels != value)
            part.remove_unreferenced_vertices()
            pts = sample(part, max(2000, samples // 4))
            vis = observed(s, pts)
            classes[name]["precision5cm"] = round(float((tree.query(pts[vis], workers=2)[0] < 0.05).mean()), 4) if vis.any() else None
            classes[name]["freeSpaceShare"] = round(float(free_space(s, pts).mean()), 4)
        out["provenance"] = classes
    return out


def depth(s, source, on_sensor=False, scale=1.0):
    rows, missing, sparse = [], 0, 0
    for f in s.frames:
        g, k = s.depth(f, "gt", max_depth=8.0), f["gt_k"]
        if source == "sensor":
            if not f.get("depth") or not (s.dir / f["depth"]).is_file():
                missing += 1
                continue
            d, dk = s.depth(f), f["depth_k"]
        else:
            try:
                d = np.load(f"{source}/{f['id']}.npy")
            except FileNotFoundError:
                missing += 1
                continue
            _, grid, _ = prov.declared(source)
            base, size = (f["k"], f["wh"]) if grid == "rgb" else (f["depth_k"], f.get("depth_wh", d.shape[::-1]))
            sx, sy = d.shape[1] / size[0], d.shape[0] / size[1]
            dk = [base[0] * sx, base[1] * sy, (base[2] + .5) * sx - .5, (base[3] + .5) * sy - .5]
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
            sparse += 1
            rows.append([np.nan] * 5 + [ok.mean(), np.nan])
            continue
        e, r = np.abs(p[ok] - z[ok]), p[ok] / z[ok]
        rows.append([e.mean(), np.sqrt((e**2).mean()), (e / z[ok]).mean(), np.median(e),
                     (np.maximum(r, 1 / r) < 1.05).mean(), ok.mean(), np.median(r) - 1])
    if not rows:
        raise SystemExit(f"no depth maps for any of the {len(s.frames)} frames of {s.name} in {source}")
    m = np.nanmean(np.array(rows), 0)
    spread = np.nanstd(np.array(rows)[:, 6])
    names = ["mae", "rmse", "absrel", "median_ae", "within_5pct", "coverage", "scale_error"]
    return dict(frames=len(rows), frames_expected=len(s.frames), frames_missing=missing, frames_too_sparse=sparse,
                coverage_all_frames=round(float(np.nansum(np.array(rows)[:, 5]) / len(s.frames)), 5),
                **{n: round(float(x), 5) for n, x in zip(names, m)}, scale_spread=round(float(spread), 5))


if __name__ == "__main__":
    a = argparse.ArgumentParser()
    a.add_argument("mode", choices=["mesh", "depth"])
    a.add_argument("scene")
    a.add_argument("target")
    a.add_argument("--samples", type=int, default=300000)
    a.add_argument("--on-sensor", action="store_true")
    a.add_argument("--frames", type=int, default=0)
    a.add_argument("--depth-scale", type=float, default=1.0)
    a.add_argument("--input", help="scene whose depth frames fed the reconstruction, for reference_unseen_share")
    o = a.parse_args()
    s = Scene(o.scene).subset(o.frames)
    print(json.dumps(mesh(s, o.target, o.samples, Scene(o.input) if o.input else None) if o.mode == "mesh" else depth(s, o.target, o.on_sensor, o.depth_scale)))
