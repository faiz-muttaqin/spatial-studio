"""Open3D TSDF fusion of a depth source into a triangle mesh.

usage: fuse.py SCENE OUT.ply [--depth DIR|sensor|gt] [--voxel M] [--depth-scale S] [--trunc V] [--conf C] [--max-depth M]
               [--frames N] [--min-weight W]
A depth DIR holds <frame id>.npy float32 metres on the RGB pixel grid.
"""
import argparse
import json
import time
from pathlib import Path

import cv2
import numpy as np
import open3d as o3d

from scene import Scene, resample


def edge_mask(d, mode, share=0.05):
    """Drop pixels beside a depth jump: they mix foreground and background.

    `jump` compares neighbouring depths, so it also drops floors and ceilings seen at a shallow angle.
    `plane` uses the fact that inverse depth is linear in the image on any plane, whatever its slope.
    """
    if mode == "jump":
        hi = cv2.dilate(d, np.ones((3, 3)))
        lo = cv2.erode(np.where(d > 0, d, 1e3).astype(np.float32), np.ones((3, 3)))
        bad = (hi - lo) > share * np.maximum(d, 1e-3)
    else:
        q = np.where(d > 0, 1 / np.maximum(d, 1e-3), 0)
        bad = np.zeros(d.shape, bool)
        for axis in (0, 1):
            a, b = np.roll(q, 1, axis), np.roll(q, -1, axis)
            bad |= (a > 0) & (b > 0) & (np.abs(a + b - 2 * q) * d > share)
    return np.where(bad, 0, d).astype(np.float32)


def main():
    a = argparse.ArgumentParser()
    a.add_argument("scene")
    a.add_argument("out", type=Path)
    a.add_argument("--depth", default="sensor")
    a.add_argument("--voxel", type=float, default=0.02)
    a.add_argument("--trunc", type=float, default=4.0, help="truncation in voxels")
    a.add_argument("--conf", type=int, default=128)
    a.add_argument("--max-depth", type=float, default=5.0)
    a.add_argument("--depth-scale", type=float, default=1.0, help="correction for a sensor's known range bias")
    a.add_argument("--frames", type=int, default=0)
    a.add_argument("--min-weight", type=float, default=1.0)
    a.add_argument("--edges", choices=["none", "jump", "plane"], default="plane")
    o = a.parse_args()
    s = Scene(o.scene).subset(o.frames)
    dev = o3d.core.Device("CPU:0")
    grid = o3d.t.geometry.VoxelBlockGrid(("tsdf", "weight", "color"), (o3d.core.float32,) * 3, ((1), (1), (3)),
                                         o.voxel, 16, 20000, dev)
    t0, used = time.time(), 0
    for f in s.frames:
        if o.depth == "sensor":
            d, k = s.depth(f, min_conf=o.conf, max_depth=o.max_depth), f["depth_k"]
        elif o.depth == "gt":
            d, k = s.depth(f, "gt", max_depth=o.max_depth), f["gt_k"]
        else:
            p = Path(o.depth) / f"{f['id']}.npy"
            if not p.exists():
                continue
            d, k = np.load(p).astype(np.float32), f["k"]
            k = [k[0] * d.shape[1] / f["wh"][0], k[1] * d.shape[0] / f["wh"][1],
                 (k[2] + .5) * d.shape[1] / f["wh"][0] - .5, (k[3] + .5) * d.shape[0] / f["wh"][1] - .5]
            d = np.where(np.isfinite(d) & (d < o.max_depth), d, 0).astype(np.float32)
        d = d * np.float32(o.depth_scale)
        if o.edges != "none":
            d = edge_mask(d, o.edges)
        rgb = resample(s.rgb(f), f["k"], k, (d.shape[1], d.shape[0]), cv2.INTER_LINEAR)
        kt = o3d.core.Tensor(np.array([[k[0], 0, k[2]], [0, k[1], k[3]], [0, 0, 1.0]]))
        ext = o3d.core.Tensor(np.linalg.inv(np.array(f["pose"])))
        di = o3d.t.geometry.Image(np.ascontiguousarray(d))
        ci = o3d.t.geometry.Image(np.ascontiguousarray(rgb.astype(np.float32) / 255))
        blocks = grid.compute_unique_block_coordinates(di, kt, ext, 1.0, o.max_depth, o.trunc)
        grid.integrate(blocks, di, ci, kt, kt, ext, 1.0, o.max_depth, o.trunc)
        used += 1
    t1 = time.time()
    mesh = grid.extract_triangle_mesh(weight_threshold=o.min_weight).to_legacy()
    lab, count, _ = mesh.cluster_connected_triangles()
    mesh.remove_triangles_by_mask(np.asarray(count)[np.asarray(lab)] < max(50, int(0.02 / o.voxel**2 * 0.5)))
    mesh.remove_unreferenced_vertices()
    o.out.parent.mkdir(parents=True, exist_ok=True)
    o3d.io.write_triangle_mesh(str(o.out), mesh)
    print(json.dumps(dict(frames=used, integrate_s=round(t1 - t0, 3), extract_s=round(time.time() - t1, 3),
                          vertices=len(mesh.vertices), triangles=len(mesh.triangles))))


main()
