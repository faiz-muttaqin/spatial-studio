"""Render a fused mesh back into every keyframe as metric depth, to feed denoised depth to a later stage.

usage: render_depth.py SCENE MESH OUT_DIR [--width PX]
"""
import argparse
from pathlib import Path

import numpy as np
import open3d as o3d

from scene import Scene, scale_k

a = argparse.ArgumentParser()
a.add_argument("scene")
a.add_argument("mesh")
a.add_argument("out", type=Path)
a.add_argument("--width", type=int, default=160)
o = a.parse_args()
s = Scene(o.scene)
o.out.mkdir(parents=True, exist_ok=True)
solid = o3d.t.geometry.RaycastingScene()
solid.add_triangles(o3d.t.geometry.TriangleMesh.from_legacy(o3d.io.read_triangle_mesh(o.mesh)))
for f in s.frames:
    wh = (o.width, round(o.width * f["wh"][1] / f["wh"][0]))
    k, c = scale_k(f["k"], f["wh"], wh), np.array(f["pose"])
    u, v = np.meshgrid(np.arange(wh[0]), np.arange(wh[1]))
    d = np.stack([(u - k[2]) / k[0], (v - k[3]) / k[1], np.ones(u.shape)], -1) @ c[:3, :3].T
    r = np.concatenate([np.broadcast_to(c[:3, 3], d.shape), d], -1).astype(np.float32)
    t = solid.cast_rays(o3d.core.Tensor(r))["t_hit"].numpy()  # the ray has z = 1, so t is optical-axis depth
    np.save(o.out / f"{f['id']}.npy", np.where(np.isfinite(t), t, 0).astype(np.float32))
print(len(s.frames), "frames")
