"""Turn a fused mesh into a web-ready GLB: simplify, unwrap, bake keyframe photos, write metres and Y-up.

usage: to_glb.py SCENE MESH.ply OUT.glb [--triangles N] [--texture PX] [--frames N] [--holdout K] [--mode texture|vertex]

Provenance comes from MESH.ply.faces.npy and survives to the file: each class is simplified on its own, so no
triangle mixes classes, and each becomes a node named measured, inferred or unknown. A mesh with no sidecar
exports as unknown. Texels no photo saw are filled from their neighbours; their share is recorded too.

The origin moves to the floor centre, because the editor places an item by its base; the offset is recorded as
`scanOffsetM` so a scan-frame position can be recovered.
"""
import argparse
import json
import os
import time
from pathlib import Path

import cv2
import fast_simplification
import numpy as np
import open3d as o3d
import xatlas

import glb
import provenance as prov
from scene import Scene, project

THREADS = int(os.environ.get("OMP_NUM_THREADS", "3"))


def caster(v, f):
    s = o3d.t.geometry.RaycastingScene(nthreads=THREADS)
    s.add_triangles(o3d.core.Tensor(v.astype(np.float32)), o3d.core.Tensor(f.astype(np.uint32)))
    return s


def bilinear(img, u, v):
    """cv2.remap stops at 32767 samples per row, so sample a point list directly."""
    x, y = u.astype(int), v.astype(int)
    fx, fy = (u - x)[:, None], (v - y)[:, None]
    i = img.astype(np.float32)
    return (i[y, x] * (1 - fx) + i[y, x + 1] * fx) * (1 - fy) + (i[y + 1, x] * (1 - fx) + i[y + 1, x + 1] * fx) * fy


def bake(s, frames, v, f, n, uv, size):
    """Blend the best views per texel, weighted by angle, distance and image border, with an occlusion test.

    Returns the atlas and the share of surface texels that at least one photo saw. Rows are processed in bands,
    so peak memory does not grow with the square of the atlas size.
    """
    flat = caster(np.concatenate([uv * size, np.zeros((len(uv), 1))], 1), f)
    solid = caster(v, f)
    img = np.zeros((size, size, 3), np.uint8)
    filled = np.zeros((size, size), bool)
    surface = 0
    photos = [(fr, s.rgb(fr)) for fr in frames] if len(frames) <= 80 else [(fr, None) for fr in frames]
    band = size if len(frames) > 80 else min(size, 1024)
    for y0 in range(0, size, band):
        rows = min(band, size - y0)
        rays = np.zeros((rows, size, 6), np.float32)
        rays[..., 0] = np.arange(size, dtype=np.float32)[None] + .5
        rays[..., 1] = np.arange(y0, y0 + rows, dtype=np.float32)[:, None] + .5
        rays[..., 2] = -1
        rays[..., 5] = 1
        hit = flat.cast_rays(o3d.core.Tensor(rays), nthreads=THREADS)
        tri = hit["primitive_ids"].numpy()
        on = tri != 0xFFFFFFFF
        bary = hit["primitive_uvs"].numpy()[on]
        del hit, rays
        surface += int(on.sum())
        w = np.stack([1 - bary.sum(1), bary[:, 0], bary[:, 1]], 1).astype(np.float32)[..., None]
        corners = f[tri[on]]
        p, nn = (v[corners] * w).sum(1), (n[corners] * w).sum(1)
        del corners, w, bary
        nn /= np.linalg.norm(nn, axis=1, keepdims=True) + 1e-9
        acc, total, best = np.zeros((len(p), 3), np.float32), np.zeros(len(p), np.float32), np.zeros(len(p), np.float32)
        for fr, photo in photos:
            c = np.array(fr["pose"])
            u, q, z = project(p, fr["k"], c)
            ww, hh = fr["wh"]
            ray = p - c[:3, 3]
            dist = np.linalg.norm(ray, axis=1)
            cos = -(ray * nn).sum(1) / np.maximum(dist, 1e-6)
            ok = np.where((z > .1) & (u > 2) & (q > 2) & (u < ww - 3) & (q < hh - 3) & (cos > .2))[0]
            if not len(ok):
                continue
            r = np.concatenate([np.repeat(c[None, :3, 3], len(ok), 0), ray[ok]], 1).astype(np.float32)
            ok = ok[solid.cast_rays(o3d.core.Tensor(r), nthreads=THREADS)["t_hit"].numpy() > 1 - .02 / np.maximum(dist[ok], .3)]
            border = np.minimum.reduce([u[ok], q[ok], ww - u[ok], hh - q[ok]]) / (0.15 * hh)
            wt = (cos[ok] / np.maximum(dist[ok], .4)) ** 2 * np.clip(border, .05, 1)
            wt = np.where(wt > .5 * best[ok], wt**3, 0)  # near-winner-takes-all keeps detail sharp
            col = bilinear(s.rgb(fr) if photo is None else photo, u[ok], q[ok])
            acc[ok] += col * wt[:, None]
            total[ok] += wt
            best[ok] = np.maximum(best[ok], np.cbrt(wt))
        r_, c_ = np.where(on)
        good = total > 0
        img[r_[good] + y0, c_[good]] = (acc[good] / total[good, None]).clip(0, 255)
        filled[r_[good] + y0, c_[good]] = True
    seen = int(filled.sum())
    if seen:
        _, lab = cv2.distanceTransformWithLabels((~filled).astype(np.uint8), cv2.DIST_L2, 3, labelType=cv2.DIST_LABEL_PIXEL)
        lut = np.zeros((lab.max() + 1, 3), np.uint8)
        lut[lab[filled]] = img[filled]
        img = lut[lab]
    return img, seen / max(surface, 1)


def simplify_by_class(v, f, colors, labels, target):
    """Simplify each provenance class separately and concatenate. Returns vertices, faces, colours, labels."""
    out_v, out_f, out_c, out_l, base = [], [], [], [], 0
    for value in prov.PRIORITY:
        part = f[labels == value]
        if not len(part):
            continue
        used, local = np.unique(part, return_inverse=True)
        pv, pf = v[used].astype(np.float32), local.reshape(-1, 3).astype(np.int32)
        want = max(4, round(target * len(part) / len(f))) if target and len(f) > target else len(part)
        if len(pf) > want:
            pv, pf = fast_simplification.simplify(pv, pf, target_count=want)
        pf = pf[(pf[:, 0] != pf[:, 1]) & (pf[:, 1] != pf[:, 2]) & (pf[:, 0] != pf[:, 2])]
        if not len(pf):
            continue
        if colors is not None:
            tree = o3d.geometry.KDTreeFlann(np.ascontiguousarray(v[used].T.astype(np.float64)))
            near = [tree.search_knn_vector_3d(x.astype(np.float64), 1)[1][0] for x in pv]
            out_c.append(colors[used][near])
        out_v.append(pv)
        out_f.append(pf + base)
        out_l.append(np.full(len(pf), value, np.uint8))
        base += len(pv)
    return (np.concatenate(out_v), np.concatenate(out_f), np.concatenate(out_c) if colors is not None else None,
            np.concatenate(out_l))


def vertex_normals(v, f):
    face = np.cross(v[f[:, 1]] - v[f[:, 0]], v[f[:, 2]] - v[f[:, 0]])
    n = np.zeros_like(v, dtype=np.float64)
    for i in range(3):
        np.add.at(n, f[:, i], face)
    length = np.linalg.norm(n, axis=1, keepdims=True)
    return np.where(length > 1e-12, n / np.maximum(length, 1e-12), [0, 0, 1]).astype(np.float32)


def main():
    a = argparse.ArgumentParser()
    a.add_argument("scene")
    a.add_argument("mesh")
    a.add_argument("out", type=Path)
    a.add_argument("--triangles", type=int, default=100000)
    a.add_argument("--texture", type=int, default=2048)
    a.add_argument("--frames", type=int, default=0)
    a.add_argument("--holdout", type=int, default=0, help="leave every K-th frame out of the bake, for scoring")
    a.add_argument("--mode", choices=["texture", "vertex"], default="texture")
    a.add_argument("--simplified", help="also write the simplified mesh here, in the scan frame, for scoring")
    o = a.parse_args()
    s = Scene(o.scene).subset(o.frames)
    frames = [fr for i, fr in enumerate(s.frames) if fr.get("pose") is not None and not (o.holdout and i % o.holdout == o.holdout - 1)]
    m = o3d.io.read_triangle_mesh(o.mesh)
    v, f = np.asarray(m.vertices).astype(np.float32), np.asarray(m.triangles).astype(np.int32)
    labels = prov.load_faces(o.mesh, len(f))
    colors = (np.asarray(m.vertex_colors) * 255).astype(np.uint8) if o.mode == "vertex" else None
    t0, before = time.time(), len(f)
    v, f, colors, labels = simplify_by_class(v, f, colors, labels, o.triangles)
    n = vertex_normals(v, f)
    if o.simplified:
        small = o3d.geometry.TriangleMesh(o3d.utility.Vector3dVector(v), o3d.utility.Vector3iVector(f))
        o3d.io.write_triangle_mesh(o.simplified, small)
        np.save(prov.faces_path(o.simplified), labels)
    t1 = time.time()
    uv = jpeg = None
    texture = None
    if o.mode == "texture":
        remap, unwrapped, uv = xatlas.parametrize(v, f.astype(np.uint32), n)
        unwrapped = unwrapped.astype(np.int32)
        if unwrapped.shape != f.shape or not (remap[unwrapped] == f).all():
            raise RuntimeError("xatlas changed the triangle order, so provenance labels would no longer line up")
        v, n, f = v[remap], n[remap], unwrapped
        t2 = time.time()
        img, seen = bake(s, frames, v, f, n, uv, o.texture)
        jpeg = cv2.imencode(".jpg", cv2.cvtColor(img, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 88])[1].tobytes()
        del img
        texture = dict(size=o.texture, photos=len(frames), texelsWithoutPhoto=round(1 - seen, 4))
    else:
        t2 = time.time()
    t3 = time.time()
    up = np.eye(3) if s.meta["up"] == [0, 1, 0] else np.array([[1, 0, 0], [0, 0, 1], [0, -1, 0.0]])
    v, n = (v @ up.T).astype(np.float32), (n @ up.T).astype(np.float32)
    lo, hi = v.min(0), v.max(0)
    offset = np.array([(lo[0] + hi[0]) / 2, lo[1], (lo[2] + hi[2]) / 2], np.float32)
    v = v - offset
    classes = prov.summary(v, f, labels)
    extras = dict(scanOffsetM=[round(float(x), 4) for x in offset], units="m", method="tsdf-fusion",
                  inferred=True if (labels == prov.INFERRED).any() else False if (labels == prov.MEASURED).all() else None,
                  provenance=classes)
    if texture:
        extras["texture"] = texture
    o.out.parent.mkdir(parents=True, exist_ok=True)
    glb.write(o.out, v, n, f, labels, prov.NAMES, extras, uv=uv, jpeg=jpeg, colors=colors)
    print(json.dumps(dict(triangles_in=before, triangles=len(f), vertices=len(v), simplify_s=round(t1 - t0, 2), unwrap_s=round(t2 - t1, 2),
                          bake_s=round(t3 - t2, 2), textured_share=texture and round(1 - texture["texelsWithoutPhoto"], 3),
                          glb_mb=round(o.out.stat().st_size / 1e6, 2), size_m=[round(float(x), 3) for x in hi - lo], provenance=classes)))


if __name__ == "__main__":
    main()
