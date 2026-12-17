"""Turn a fused mesh into a web-ready GLB: simplify, unwrap, bake keyframe photos, write metres and Y-up.

usage: to_glb.py SCENE MESH.ply OUT.glb [--triangles N] [--texture PX] [--frames N] [--mode texture|vertex]
The origin moves to the floor centre, because the editor places an item by its base; the offset is
recorded in the node extras so a scan-frame position can be recovered.
"""
import argparse
import io
import json
import time
from pathlib import Path

import cv2
import fast_simplification
import numpy as np
import open3d as o3d
import trimesh
import xatlas
from PIL import Image

from scene import Scene, project


def caster(v, f):
    s = o3d.t.geometry.RaycastingScene(nthreads=3)
    s.add_triangles(o3d.core.Tensor(v.astype(np.float32)), o3d.core.Tensor(f.astype(np.uint32)))
    return s


def bilinear(img, u, v):
    """cv2.remap stops at 32767 samples per row, so sample a point list directly."""
    x, y = u.astype(int), v.astype(int)
    fx, fy = (u - x)[:, None], (v - y)[:, None]
    i = img.astype(np.float32)
    return (i[y, x] * (1 - fx) + i[y, x + 1] * fx) * (1 - fy) + (i[y + 1, x] * (1 - fx) + i[y + 1, x + 1] * fx) * fy


def bake(s, v, f, n, uv, size):
    """Blend the best views per texel, weighted by angle, distance and image border, with an occlusion test."""
    flat = np.concatenate([uv * size, np.zeros((len(uv), 1))], 1)
    y, x = np.mgrid[0:size, 0:size].astype(np.float32)
    rays = np.stack([x + .5, y + .5, np.full_like(x, -1), *np.zeros((2, size, size), np.float32), np.ones_like(x)], -1)
    hit = caster(flat, f).cast_rays(o3d.core.Tensor(rays), nthreads=3)
    tri = hit["primitive_ids"].numpy()
    on = tri != 0xFFFFFFFF
    bary = hit["primitive_uvs"].numpy()[on]
    w = np.stack([1 - bary.sum(1), bary[:, 0], bary[:, 1]], 1)[..., None]
    p, nn = (v[f[tri[on]]] * w).sum(1), (n[f[tri[on]]] * w).sum(1)
    nn /= np.linalg.norm(nn, axis=1, keepdims=True) + 1e-9
    solid = caster(v, f)
    acc, total, best = np.zeros((len(p), 3)), np.zeros(len(p)), np.zeros(len(p))
    for fr in s.frames:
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
        ok = ok[solid.cast_rays(o3d.core.Tensor(r), nthreads=3)["t_hit"].numpy() > 1 - .02 / np.maximum(dist[ok], .3)]
        border = np.minimum.reduce([u[ok], q[ok], ww - u[ok], hh - q[ok]]) / (0.15 * hh)
        wt = (cos[ok] / np.maximum(dist[ok], .4)) ** 2 * np.clip(border, .05, 1)
        wt = np.where(wt > .5 * best[ok], wt**3, 0)  # near-winner-takes-all keeps detail sharp
        col = bilinear(s.rgb(fr), u[ok], q[ok])
        acc[ok] += col * wt[:, None]
        total[ok] += wt
        best[ok] = np.maximum(best[ok], np.cbrt(wt))
    img = np.zeros((size, size, 3), np.float32)
    filled = np.zeros((size, size), bool)
    rows, cols = np.where(on)
    good = total > 0
    img[rows[good], cols[good]] = acc[good] / total[good, None]
    filled[rows[good], cols[good]] = True
    _, lab = cv2.distanceTransformWithLabels((~filled).astype(np.uint8), cv2.DIST_L2, 3, labelType=cv2.DIST_LABEL_PIXEL)
    lut = np.zeros((lab.max() + 1, 3), np.float32)
    lut[lab[filled]] = img[filled]
    return lut[lab].clip(0, 255).astype(np.uint8), float(good.mean())


def main():
    a = argparse.ArgumentParser()
    a.add_argument("scene")
    a.add_argument("mesh")
    a.add_argument("out", type=Path)
    a.add_argument("--triangles", type=int, default=100000)
    a.add_argument("--texture", type=int, default=2048)
    a.add_argument("--frames", type=int, default=0)
    a.add_argument("--mode", default="texture")
    a.add_argument("--simplified", help="also write the simplified mesh here, in the scan frame, for scoring")
    o = a.parse_args()
    s = Scene(o.scene).subset(o.frames)
    m = o3d.io.read_triangle_mesh(o.mesh)
    v, f = np.asarray(m.vertices).astype(np.float32), np.asarray(m.triangles).astype(np.int32)
    t0, before = time.time(), len(f)
    if o.triangles and len(f) > o.triangles:
        v, f = fast_simplification.simplify(v, f, target_count=o.triangles)
    small = o3d.geometry.TriangleMesh(o3d.utility.Vector3dVector(v), o3d.utility.Vector3iVector(f))
    small.remove_degenerate_triangles()
    small.compute_vertex_normals()
    v, f, n = np.asarray(small.vertices), np.asarray(small.triangles), np.asarray(small.vertex_normals)
    if o.simplified:
        o3d.io.write_triangle_mesh(o.simplified, small)
    t1 = time.time()
    covered = None
    if o.mode == "texture":
        remap, f, uv = xatlas.parametrize(v.astype(np.float32), f.astype(np.uint32), n.astype(np.float32))
        v, n, f = v[remap], n[remap], f.astype(np.int32)
        t2 = time.time()
        img, covered = bake(s, v, f, n, uv, o.texture)
        buf = io.BytesIO()
        Image.fromarray(img).save(buf, "JPEG", quality=88)
        material = trimesh.visual.material.PBRMaterial(baseColorTexture=Image.open(buf), metallicFactor=0, roughnessFactor=1, doubleSided=True)
        visual = trimesh.visual.TextureVisuals(uv=np.stack([uv[:, 0], 1 - uv[:, 1]], 1), material=material)
    else:
        t2 = time.time()
        tree = o3d.geometry.KDTreeFlann(m)
        near = [tree.search_knn_vector_3d(x, 1)[1][0] for x in v]
        visual = trimesh.visual.ColorVisuals(vertex_colors=(np.asarray(m.vertex_colors)[near] * 255).astype(np.uint8))
    t3 = time.time()
    up = np.eye(3) if s.meta["up"] == [0, 1, 0] else np.array([[1, 0, 0], [0, 0, 1], [0, -1, 0.0]])
    v, n = v @ up.T, n @ up.T
    lo, hi = v.min(0), v.max(0)
    offset = np.array([(lo[0] + hi[0]) / 2, lo[1], (lo[2] + hi[2]) / 2])
    t = trimesh.Trimesh(v - offset, f, vertex_normals=n, process=False)
    t.visual = visual
    sc = trimesh.Scene()
    sc.add_geometry(t, node_name="reconstruction")
    sc.metadata.update(scanOffsetM=offset.round(4).tolist(), units="m", method="tsdf-fusion", inferred=False)
    o.out.parent.mkdir(parents=True, exist_ok=True)
    o.out.write_bytes(sc.export(file_type="glb"))
    print(json.dumps(dict(triangles_in=before, triangles=len(f), vertices=len(v), simplify_s=round(t1 - t0, 2), unwrap_s=round(t2 - t1, 2),
                          bake_s=round(t3 - t2, 2), textured_share=covered and round(covered, 3), glb_mb=round(o.out.stat().st_size / 1e6, 2),
                          size_m=(hi - lo).round(3).tolist())))


main()
