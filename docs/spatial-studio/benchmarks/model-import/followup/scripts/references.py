"""Reference solids for measure_fidelity.py, in millimetres, Z up, absolute coordinates.

A reference JSON is either
  {"name": ..., "kind": "mesh", "obj": "<file next to the json>", "metres_per_unit": m}
or
  {"name": ..., "kind": "cylinder" | "cone" | "sphere" | "torus" | "box" | "plate" | "fillet-box",
   "metres_per_unit": m, ...parameters in mm}

Analytic kinds use closed-form signed distance functions, volumes and bounds.
"""

import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

import numpy as np
import trimesh


@dataclass
class Reference:
    name: str
    metres_per_unit: float
    bounds_mm: tuple
    volume_mm3: float | None
    distance_mm: Callable[[np.ndarray], np.ndarray]
    sample_mm: Callable[[int], np.ndarray]


def surface_distance(mesh, points, chunk=200):
    """Unsigned point-to-mesh distance, in chunks: sliver triangles make the candidate sets large."""
    return np.concatenate(
        [trimesh.proximity.closest_point(mesh, points[i : i + chunk])[1] for i in range(0, len(points), chunk)]
    )


def _box_sdf(p, centre, half):
    q = np.abs(p - centre) - half
    return np.linalg.norm(np.maximum(q, 0), axis=1) + np.minimum(q.max(1), 0)


def _mesh(spec, folder):
    mesh = trimesh.load(folder / spec["obj"], force="mesh", process=False)
    mesh.vertices = mesh.vertices * spec["metres_per_unit"] * 1000.0
    origin = mesh.vertices.mean(0)
    local = mesh.copy()
    local.vertices = mesh.vertices - origin
    a, b, c = (local.vertices[local.faces[:, i]] for i in range(3))
    volume = abs(float(np.einsum("ij,ij->i", a, np.cross(b, c)).sum() / 6)) if spec.get("solid", True) else None

    def distance(points):
        return surface_distance(local, points - origin)

    def sample(n):
        return trimesh.sample.sample_surface(local, n, seed=11)[0] + origin

    return Reference(
        spec["name"], spec["metres_per_unit"], (mesh.vertices.min(0), mesh.vertices.max(0)), volume, distance, sample
    )


def _analytic(spec):
    kind = spec["kind"]
    rng = np.random.default_rng(11)
    if kind == "box":
        size = np.array(spec["size"], float)
        low = np.array(spec.get("min", [0, 0, 0]), float)
        sdf = lambda p: _box_sdf(p, low + size / 2, size / 2)
        bounds, volume = (low, low + size), float(size.prod())
        surface = trimesh.creation.box(size)
        surface.apply_translation(low + size / 2)
    elif kind == "cylinder":
        r, h = spec["radius"], spec["height"]

        def sdf(p):
            q = np.c_[np.hypot(p[:, 0], p[:, 1]) - r, np.abs(p[:, 2] - h / 2) - h / 2]
            return np.linalg.norm(np.maximum(q, 0), axis=1) + np.minimum(q.max(1), 0)

        bounds, volume = (np.array([-r, -r, 0.0]), np.array([r, r, float(h)])), math.pi * r * r * h
        surface = trimesh.creation.cylinder(radius=r, height=h, sections=2048)
        surface.apply_translation([0, 0, h / 2])
    elif kind == "cone":
        r, h = spec["radius"], spec["height"]
        cx, cy, z0 = spec["base_centre"]

        def sdf(p):
            q = np.c_[np.hypot(p[:, 0] - cx, p[:, 1] - cy), p[:, 2] - z0]
            a, b = np.array([r, 0.0]), np.array([0.0, h])
            t = np.clip(((q - a) @ (b - a)) / ((b - a) @ (b - a)), 0, 1)
            side = np.linalg.norm(q - (a + t[:, None] * (b - a)), axis=1)
            base = np.hypot(np.maximum(q[:, 0] - r, 0), q[:, 1])
            return np.minimum(side, base)

        bounds = (np.array([cx - r, cy - r, z0]), np.array([cx + r, cy + r, z0 + h]))
        volume = math.pi * r * r * h / 3
        surface = trimesh.creation.cone(radius=r, height=h, sections=2048)
        surface.apply_translation([cx, cy, z0])
    elif kind == "sphere":
        r = spec["radius"]
        sdf = lambda p: np.linalg.norm(p, axis=1) - r
        bounds, volume = (np.full(3, -float(r)), np.full(3, float(r))), 4 / 3 * math.pi * r**3
        surface = trimesh.creation.icosphere(subdivisions=7, radius=r)
    elif kind == "torus":
        major, minor = spec["major"], spec["minor"]
        sdf = lambda p: np.hypot(np.hypot(p[:, 0], p[:, 1]) - major, p[:, 2]) - minor
        edge = major + minor
        bounds = (np.array([-edge, -edge, -float(minor)]), np.array([edge, edge, float(minor)]))
        volume = 2 * math.pi**2 * major * minor**2
        surface = trimesh.creation.torus(major, minor, major_sections=1024, minor_sections=256)
    elif kind == "plate":
        size = np.array(spec["size"], float)
        r = spec["hole_radius"]
        cx, cy = size[0] / 2, size[1] / 2

        def sdf(p):
            hole = r - np.hypot(p[:, 0] - cx, p[:, 1] - cy)
            return np.maximum(_box_sdf(p, size / 2, size / 2), hole)

        bounds = (np.zeros(3), size)
        volume = float(size.prod()) - math.pi * r * r * size[2]
        surface = None
    elif kind == "fillet-box":
        size = np.array(spec["size"], float)
        r = spec["radius"]
        sdf = lambda p: _box_sdf(p, size / 2, size / 2 - r) - r
        core = size - 2 * r
        a, b, c = core
        volume = (
            a * b * c + 2 * r * (a * b + b * c + c * a) + math.pi * r * r * (a + b + c) + 4 / 3 * math.pi * r**3
        )
        bounds, surface = (np.zeros(3), size), None
    else:
        raise ValueError(f"unknown reference kind {kind}")

    def distance(points):
        return np.abs(sdf(points))

    def sample(n):
        if surface is not None:
            return trimesh.sample.sample_surface(surface, n, seed=11)[0]
        # Rejection-project random points onto the zero level set of the distance function.
        low, high = bounds
        out = []
        step = 1e-4
        while sum(len(x) for x in out) < n:
            p = rng.uniform(low - 1, high + 1, (n * 4, 3))
            for _ in range(12):
                d = sdf(p)
                grad = np.stack([(sdf(p + step * e) - d) / step for e in np.eye(3)], axis=1)
                norm = np.maximum((grad * grad).sum(1), 1e-12)
                p = p - (d / norm)[:, None] * grad
            out.append(p[np.abs(sdf(p)) < 1e-6])
        return np.concatenate(out)[:n]

    return Reference(spec["name"], spec["metres_per_unit"], bounds, float(volume), distance, sample)


def load(path: Path) -> Reference:
    spec = json.loads(path.read_text())
    return _mesh(spec, path.parent) if spec["kind"] == "mesh" else _analytic(spec)
