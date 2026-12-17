#!/usr/bin/env python3
"""Synthetic adapter smoke only: no phone, model weights, or reconstruction engine."""
import json
import platform

import numpy as np


def main():
    w, h = 160, 120
    fx, fy, cx, cy = 125.0, 128.0, 80.0, 60.0
    v, u = np.indices((h, w), dtype=np.float64)
    raw = np.rint(2200 + 2 * u + 3 * v).astype("<u2")
    z = raw.astype(np.float64) / 1000
    x, y = (u - cx) / fx, (v - cy) / fy
    one = np.ones_like(z)
    gl = np.stack((z * x, -z * y, -z, one), axis=-1).reshape(-1, 4)
    cv = np.stack((z * x, z * y, z, one), axis=-1).reshape(-1, 4)
    yaw, pitch = np.deg2rad([27, -12])
    cyaw, syaw, cp, sp = np.cos(yaw), np.sin(yaw), np.cos(pitch), np.sin(pitch)
    ry = np.array([[cyaw, 0, syaw], [0, 1, 0], [-syaw, 0, cyaw]])
    rx = np.array([[1, 0, 0], [0, cp, -sp], [0, sp, cp]])
    tgl = np.eye(4)
    tgl[:3, :3] = ry @ rx
    tgl[:3, 3] = [1.2, 1.45, -0.7]
    tgl = tgl.flatten(order="F").reshape((4, 4), order="F")
    tcv = tgl @ np.diag([1, -1, -1, 1])
    world = gl @ tgl.T
    world_cv = cv @ tcv.T
    cam = world @ np.linalg.inv(tcv).T
    uv = np.stack((fx * cam[:, 0] / cam[:, 2] + cx,
                   fy * cam[:, 1] / cam[:, 2] + cy), axis=-1)
    pixel = np.stack((u, v), axis=-1).reshape(-1, 2)
    point_err = np.linalg.norm(world[:, :3] - world_cv[:, :3], axis=1)
    reproj = np.linalg.norm(uv - pixel, axis=1)
    depth_err = np.abs(cam[:, 2] - z.ravel())
    # Deliberately wrong conventions must fail (otherwise the fixture is weak).
    bad_axis = cv @ tgl.T
    rays = cv.copy()
    rays[:, :3] /= np.sqrt(1 + x*x + y*y).ravel()[:, None]
    bad_range = rays @ tcv.T
    half = cv.copy()
    half[:, 0] += z.ravel() * 0.5 / fx
    half[:, 1] += z.ravel() * 0.5 / fy
    bad_pixel = half @ tcv.T

    def median_error(points):
        return float(np.median(np.linalg.norm(points[:, :3] - world[:, :3], axis=1)))

    results = {
        "scope": "synthetic algebra only; not engine or physical accuracy",
        "python": platform.python_version(),
        "numpy": np.__version__,
        "machine": platform.machine(),
        "points": len(world),
        "max_world_error_m": float(point_err.max()),
        "max_reprojection_error_px": float(reproj.max()),
        "max_z_error_m": float(depth_err.max()),
        "negative_control_median_axis_error_m": median_error(bad_axis),
        "negative_control_median_ray_range_error_m": median_error(bad_range),
        "negative_control_median_half_pixel_error_m": median_error(bad_pixel),
        "negative_control_mm_as_m_scale": float(np.median(raw / z)),
    }
    assert results["max_world_error_m"] < 1e-10
    assert results["max_reprojection_error_px"] < 1e-9
    assert results["max_z_error_m"] < 1e-10
    assert results["negative_control_median_axis_error_m"] > 1
    assert results["negative_control_median_ray_range_error_m"] > 0.05
    assert results["negative_control_median_half_pixel_error_m"] > 0.005
    assert results["negative_control_mm_as_m_scale"] == 1000
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
