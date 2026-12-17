"""Synthetic rooms with exact dimensions and a phone-like 160x90 depth sensor. No private data.

usage: synthetic.py OUT [--shape box|lshape] [--glass] [--mirror] [--drift M] [--noise REL] [--frames N] [--seed S]

World is Y-up metres like ARCore. The sensor sees through glass and sees the reflected room in a
mirror, as a real one does; `gt` holds the true first surface (the glass or mirror plane).
"""
import argparse
from pathlib import Path

import cv2
import numpy as np
import open3d as o3d

from scene import FLIP, scale_k, write_depth, write_scene

H = 2.6
OUTLINES = {
    "box": [(0, 0), (5.2, 0), (5.2, 3.8), (0, 3.8)],
    "lshape": [(0, 0), (6.0, 0), (6.0, 2.7), (3.6, 2.7), (3.6, 4.5), (0, 4.5)],
}
FURNITURE = [((0.4, 0.0, 2.6), (1.0, 0.75, 1.0)), ((4.2, 0.0, 0.1), (0.8, 1.9, 0.5)), ((2.3, 0.0, 0.6), (0.45, 0.45, 0.45))]


def quad(a, b, c, d):
    return np.array([[a, b, c], [a, c, d]], np.float32)


def wall(p, q, y0=0.0, y1=H):
    return quad((p[0], y0, p[1]), (q[0], y0, q[1]), (q[0], y1, q[1]), (p[0], y1, p[1]))


def slab(poly, y):
    # Both outlines split into rectangles anchored on existing corners.
    if len(poly) == 4:
        rects = [(0, 0, *poly[2])]
    else:
        rects = [(0, 0, 6.0, 2.7), (0, 2.7, 3.6, 4.5)]
    return np.concatenate([quad((a, y, b), (c, y, b), (c, y, d), (a, y, d)) for a, b, c, d in rects])


def boxes():
    out = []
    for (x, y, z), (w, h, d) in FURNITURE:
        m = o3d.geometry.TriangleMesh.create_box(w, h, d).translate((x, y, z))
        out.append(np.asarray(m.vertices)[np.asarray(m.triangles)].astype(np.float32))
    return out


def soup(tris):
    t = np.concatenate(tris)
    s = o3d.t.geometry.RaycastingScene(nthreads=2)
    s.add_triangles(o3d.core.Tensor(t.reshape(-1, 3)), o3d.core.Tensor(np.arange(len(t) * 3, dtype=np.uint32).reshape(-1, 3)))
    return s, t


def cast(scene, origin, dirs):
    r = np.concatenate([np.broadcast_to(origin, dirs.shape), dirs], -1).astype(np.float32)
    a = scene.cast_rays(o3d.core.Tensor(r), nthreads=2)
    return a["t_hit"].numpy(), a["primitive_normals"].numpy()


def texture(p, n, rng_table):
    """Band-limited value noise on the hit point, so features and shading exist at several scales."""
    v = np.zeros(p.shape[:-1])
    for scale, amp in ((3, .3), (11, .35), (37, .35)):
        g = np.floor(p * scale).astype(int)
        v += amp * rng_table[(g[..., 0] * 73856093 ^ g[..., 1] * 19349663 ^ g[..., 2] * 83492791) % len(rng_table)]
    tint = 0.55 + 0.45 * np.abs(n)
    return np.clip(255 * (0.25 + 0.7 * v[..., None]) * tint, 0, 255)


def main():
    a = argparse.ArgumentParser()
    a.add_argument("out", type=Path)
    a.add_argument("--shape", default="box")
    a.add_argument("--glass", action="store_true")
    a.add_argument("--mirror", action="store_true")
    a.add_argument("--drift", type=float, default=0.0, help="accumulated position drift over the walk, metres")
    a.add_argument("--noise", type=float, default=0.015, help="range error as a share of distance")
    a.add_argument("--frames", type=int, default=60)
    a.add_argument("--seed", type=int, default=1)
    o = a.parse_args()
    rng = np.random.default_rng(o.seed)
    poly = OUTLINES[o.shape]
    edges = list(zip(poly, poly[1:] + poly[:1]))
    opaque = [slab(poly, 0.0), slab(poly, H)] + boxes()
    pane = None
    for i, (p, q) in enumerate(edges):
        if o.glass and i == 1:
            pane = wall(p, q)  # floor to ceiling glass on the x = max wall
        else:
            opaque.append(wall(p, q))
    if o.glass:  # garden behind the pane: ground and a far fence
        x = poly[1][0]
        opaque += [quad((x, 0, -4), (x + 6, 0, -4), (x + 6, 0, 8), (x, 0, 8)), wall((x + 6, -4), (x + 6, 8))]
    mirror = wall((1.2, 0.01), (2.6, 0.01), 0.4, 2.0) if o.mirror else None
    real, _ = soup(opaque)
    first, _ = soup(opaque + [t for t in (pane, mirror) if t is not None])
    mscene = soup([mirror])[0] if o.mirror else None
    table = rng.random(4096)
    wh, dwh = (640, 360), (160, 90)
    k = [420.0, 420.0, 319.5, 179.5]
    dk = scale_k(k, wh, dwh)
    cx, cz = (2.5, 1.9) if o.shape == "box" else (2.4, 1.9)
    frames, walk = [], rng.normal(size=(o.frames, 3)).cumsum(0)
    walk = (walk - walk[0]) / max(1e-9, np.linalg.norm(walk[-1] - walk[0])) * o.drift
    for i in range(o.frames):
        th = 2 * np.pi * i / o.frames * 1.15
        pos = np.array([cx + 0.8 * np.cos(th), 1.4, cz + 0.6 * np.sin(th)])
        yaw, pitch = th + 0.25 * np.sin(3 * th), 0.45 * np.sin(5 * th)
        fwd = np.array([np.cos(pitch) * np.cos(yaw), np.sin(pitch), np.cos(pitch) * np.sin(yaw)])
        right = np.array([-np.sin(yaw), 0, np.cos(yaw)])
        gl = np.eye(4)
        gl[:3, :3] = np.stack([right, np.cross(right, fwd), -fwd], 1)
        gl[:3, 3] = pos
        cv = gl @ FLIP

        def rays(kk, size):
            u, v = np.meshgrid(np.arange(size[0]), np.arange(size[1]))
            return np.stack([(u - kk[2]) / kk[0], (v - kk[3]) / kk[1], np.ones_like(u)], -1) @ cv[:3, :3].T

        def seen(kk, size):
            """Optical-axis depth, hit point and normal of what light actually reaches the sensor."""
            d = rays(kk, size)
            t, n = cast(real, pos, d)
            hit = pos + t[..., None] * d
            if mscene is not None:
                tm, _ = cast(mscene, pos, d)
                on = tm < t
                at, rd = pos + tm[..., None] * d, d * np.array([1, 1, -1])
                r = np.concatenate([np.where(on[..., None], at + 1e-3 * rd, 0), rd], -1).astype(np.float32)
                b = real.cast_rays(o3d.core.Tensor(r), nthreads=2)
                tb, nb = b["t_hit"].numpy(), b["primitive_normals"].numpy()
                hit = np.where(on[..., None], at + tb[..., None] * rd, hit)
                n, t = np.where(on[..., None], nb, n), np.where(on, tm + tb, t)
            return np.where(np.isfinite(t), t, 0), np.nan_to_num(hit, posinf=0, neginf=0), n

        z, hit, n = seen(k, wh)
        img = texture(hit, n, table) * (z > 0)[..., None]
        (o.out / "rgb").mkdir(parents=True, exist_ok=True)
        cv2.imwrite(str(o.out / "rgb" / f"{i}.png"), img.astype(np.uint8))
        gt, _ = cast(first, pos, rays(k, wh))
        write_depth(o.out / "gt" / f"{i}.png", np.where(np.isfinite(gt), gt, 0))
        dz, _, dn = seen(dk, dwh)
        view = rays(dk, dwh)
        cos = np.abs((dn * view).sum(-1)) / np.linalg.norm(view, axis=-1)
        sigma = o.noise * dz * (1 + 2 * (cos < 0.3)) + 0.004
        smooth = cv2.GaussianBlur(rng.normal(size=dz.shape), (0, 0), 3) * 6  # errors are spatially correlated
        dz = dz + sigma * (0.7 * smooth + 0.5 * rng.normal(size=dz.shape))
        # Assumed, not measured on a phone: confidence 128 at about 14 cm expected error.
        conf = np.clip(255 * np.exp(-sigma / 0.2) + rng.normal(0, 25, dz.shape), 0, 255)
        bad = rng.random(dz.shape) < 0.04  # outliers, reported mostly with low confidence
        dz = np.where(bad, dz * rng.uniform(0.6, 1.5, dz.shape), dz)
        conf = np.where(bad, rng.uniform(0, 150, dz.shape), conf)
        dz[(dz > 8) | (dz < 0.2) | (rng.random(dz.shape) < 0.05)] = 0
        write_depth(o.out / "depth" / f"{i}.png", dz)
        (o.out / "conf").mkdir(exist_ok=True)
        cv2.imwrite(str(o.out / "conf" / f"{i}.png"), conf.astype(np.uint8))
        given = cv.copy()
        given[:3, 3] += walk[i]
        f = dict(id=str(i), t=i / 2, rgb=f"rgb/{i}.png", k=k, wh=wh, pose=given.tolist(), true_pose=cv.tolist(),
                 depth=f"depth/{i}.png", conf=f"conf/{i}.png", depth_k=dk, depth_provenance="measured",
                 gt=f"gt/{i}.png", gt_k=k)
        frames.append(f)
    xs, zs = zip(*poly)
    write_scene(o.out, name=o.out.name, source="synthetic", up=[0, 1, 0], frames=frames, outline=poly,
                options={k_: str(v) for k_, v in vars(o).items() if k_ != "out"},
                dims=dict(width=max(xs), length=max(zs), height=H))
    print(o.out.name, o.frames, "frames")


main()
