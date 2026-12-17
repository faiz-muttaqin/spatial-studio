"""Open3D TSDF fusion into a triangle mesh whose triangles carry provenance.

usage: fuse.py SCENE OUT.ply [--depth DIR|sensor|gt] [--fill DIR] [--voxel M] [--depth-scale S] [--trunc V]
               [--conf C] [--max-depth M] [--frames N] [--min-weight W]

`--depth` is fused as it is. `--fill` adds surface only where that fusion has none: it is masked out of every
pixel whose ray already meets the first mesh, and any triangle it still produces next to that mesh is dropped.
Estimated depth therefore cannot move measured geometry.

A depth DIR holds <frame id>.npy float32 metres and may hold provenance.json (see provenance.py). Frames of a
scene may declare their own `depth_provenance`; with `--depth sensor`, each class is fused in turn, measured
first, and every later class is treated as fill.

Writes OUT.ply, OUT.ply.faces.npy (a label per triangle) and OUT.ply.json. A frame that cannot be used is
counted with its reason, never skipped silently.
"""
import argparse
import json
import sys
import time
from collections import Counter
from pathlib import Path

import cv2
import numpy as np
import open3d as o3d

import provenance as prov
from scene import Scene, resample, scale_k


def edge_mask(d, mode, share=0.05):
    """Drop pixels beside a depth jump: they mix foreground and background.

    `jump` compares neighbouring depths, so it also drops floors and ceilings seen at a shallow angle.
    `plane` uses the fact that inverse depth is linear in the image on any plane, whatever its slope.
    """
    if mode == "none":
        return d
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


def sources(s, o, source, skipped):
    """Yield (label, frame, depth in metres, intrinsics) for every usable frame of one depth source."""
    if source not in ("sensor", "gt"):
        label, grid, _ = prov.declared(source)
    for f in s.frames:
        if f.get("pose") is None:
            skipped["no_pose"] += 1
            continue
        if source in ("sensor", "gt"):
            key = "depth" if source == "sensor" else "gt"
            if not f.get(key):
                skipped["no_depth"] += 1
                continue
            if not (s.dir / f[key]).is_file():
                skipped["depth_file_missing"] += 1
                continue
            if source == "sensor":
                d, k = s.depth(f, min_conf=o.conf, max_depth=o.max_depth), f["depth_k"]
                label = prov.BY_NAME[f.get("depth_provenance", "unknown")]
            else:
                d, k, label = s.depth(f, "gt", max_depth=o.max_depth), f["gt_k"], prov.MEASURED
        else:
            path = Path(source) / f"{f['id']}.npy"
            if not path.is_file():
                skipped["depth_file_missing"] += 1
                continue
            d = np.load(path).astype(np.float32)
            base, size = (f["k"], f["wh"]) if grid == "rgb" else (f["depth_k"], f.get("depth_wh", d.shape[::-1]))
            k = scale_k(base, size, d.shape[::-1])
            d = np.where(np.isfinite(d) & (d > 0) & (d < o.max_depth), d, 0).astype(np.float32)
        d = edge_mask(d * np.float32(o.depth_scale if source == "sensor" else 1), o.edges)
        if not (d > 0).any():
            skipped["no_valid_depth"] += 1
            continue
        yield label, f, d, k


def integrate(s, o, items, skipped):
    grid = o3d.t.geometry.VoxelBlockGrid(("tsdf", "weight", "color"), (o3d.core.float32,) * 3, ((1), (1), (3)),
                                         o.voxel, 16, o.blocks, o3d.core.Device("CPU:0"))
    used = 0
    for f, d, k in items:
        if not (d > 0).any():
            continue
        rgb = resample(s.rgb(f), f["k"], k, (d.shape[1], d.shape[0]), cv2.INTER_LINEAR)
        kt = o3d.core.Tensor(np.array([[k[0], 0, k[2]], [0, k[1], k[3]], [0, 0, 1.0]]))
        ext = o3d.core.Tensor(np.linalg.inv(np.array(f["pose"])))
        di = o3d.t.geometry.Image(np.ascontiguousarray(d))
        ci = o3d.t.geometry.Image(np.ascontiguousarray(rgb.astype(np.float32) / 255))
        try:
            blocks = grid.compute_unique_block_coordinates(di, kt, ext, 1.0, o.max_depth, o.trunc)
        except RuntimeError as e:
            # Open3D looks for blocks on a grid of pixels and aborts when none of them has depth.
            if "No block is touched" not in str(e):
                raise
            skipped["too_little_depth"] += 1
            continue
        grid.integrate(blocks, di, ci, kt, kt, ext, 1.0, o.max_depth, o.trunc)
        used += 1
    if not used:
        return o3d.geometry.TriangleMesh()
    mesh = grid.extract_triangle_mesh(weight_threshold=o.min_weight).to_legacy()
    return mesh


def drop_small(mesh, voxel):
    if len(mesh.triangles):
        lab, count, _ = mesh.cluster_connected_triangles()
        mesh.remove_triangles_by_mask(np.asarray(count)[np.asarray(lab)] < max(50, int(0.02 / voxel**2 * 0.5)))
        mesh.remove_unreferenced_vertices()
    return mesh


def raycaster(mesh):
    scene = o3d.t.geometry.RaycastingScene()
    scene.add_triangles(o3d.t.geometry.TriangleMesh.from_legacy(mesh))
    return scene


def mask_covered(accepted, f, d, k):
    """Zero the pixels of `d` whose ray already meets the accepted surface."""
    pose = np.asarray(f["pose"], np.float64)
    u, v = np.meshgrid(np.arange(d.shape[1]), np.arange(d.shape[0]))
    dirs = np.stack([(u - k[2]) / k[0], (v - k[3]) / k[1], np.ones(u.shape)], -1) @ pose[:3, :3].T
    rays = np.concatenate([np.broadcast_to(pose[:3, 3], dirs.shape), dirs], -1).astype(np.float32)
    hit = np.isfinite(accepted.cast_rays(o3d.core.Tensor(rays))["t_hit"].numpy())
    return np.where(hit, 0, d).astype(np.float32)


def main():
    a = argparse.ArgumentParser()
    a.add_argument("scene")
    a.add_argument("out", type=Path)
    a.add_argument("--depth", default="sensor")
    a.add_argument("--fill", help="depth folder that may only add surface the first fusion lacks")
    a.add_argument("--voxel", type=float, default=0.02)
    a.add_argument("--trunc", type=float, default=4.0, help="truncation in voxels")
    a.add_argument("--conf", type=int, default=128)
    a.add_argument("--max-depth", type=float, default=5.0)
    a.add_argument("--depth-scale", type=float, default=1.0, help="correction for a sensor's known range bias")
    a.add_argument("--frames", type=int, default=0)
    a.add_argument("--min-weight", type=float, default=1.0)
    a.add_argument("--edges", choices=["none", "jump", "plane"], default="plane")
    a.add_argument("--blocks", type=int, default=2000,
                   help="voxel blocks allocated up front, about 80 kB each; the grid grows past it and the surface is the same")
    o = a.parse_args()
    s = Scene(o.scene).subset(o.frames)
    t0 = time.time()

    skipped, fill_skipped = Counter(), Counter()
    by_label = {}
    for label, f, d, k in sources(s, o, o.depth, skipped):
        by_label.setdefault(label, []).append((f, d, k))
    stages = [(label, by_label[label]) for label in prov.PRIORITY if label in by_label]
    used = sum(len(items) for _, items in stages)
    fill_stage = len(stages) if o.fill else None
    if o.fill:
        label, _, _ = prov.declared(o.fill)
        stages.append((label, [(f, d, k) for _, f, d, k in sources(s, o, o.fill, fill_skipped)]))

    mesh, labels = o3d.geometry.TriangleMesh(), np.zeros(0, np.uint8)
    for i, (label, items) in enumerate(stages):
        counts = fill_skipped if i == fill_stage else skipped
        if len(mesh.triangles):
            accepted = raycaster(mesh)
            part = integrate(s, o, ((f, mask_covered(accepted, f, d, k), k) for f, d, k in items), counts)
            if len(part.triangles):
                c = np.asarray(part.vertices)[np.asarray(part.triangles)].mean(1).astype(np.float32)
                near = accepted.compute_distance(o3d.core.Tensor(c)).numpy() < 2 * o.voxel
                part.remove_triangles_by_mask(near)
        else:
            part = integrate(s, o, items, counts)
        part = drop_small(part, o.voxel)
        mesh += part
        labels = np.concatenate([labels, np.full(len(part.triangles), label, np.uint8)])

    t1 = time.time()
    o.out.parent.mkdir(parents=True, exist_ok=True)
    used -= skipped["too_little_depth"]
    report = dict(frames=used, frames_expected=len(s.frames), skipped=dict(skipped), integrate_s=round(t1 - t0, 3),
                  vertices=len(mesh.vertices), triangles=len(mesh.triangles),
                  provenance=prov.summary(np.asarray(mesh.vertices), np.asarray(mesh.triangles), labels))
    if o.fill:
        report["fill_skipped"] = dict(fill_skipped)
    if not len(mesh.triangles):
        print(json.dumps(report | dict(error="no surface was reconstructed")))
        sys.exit(2)
    o3d.io.write_triangle_mesh(str(o.out), mesh)
    np.save(prov.faces_path(o.out), labels)
    Path(f"{o.out}.json").write_text(json.dumps(report))
    print(json.dumps(report))


if __name__ == "__main__":
    main()
