#!/usr/bin/env python3
"""Surface deviation of decoded optimisation variants from their source GLB, in millimetres.

    measure_variants.py <source.glb> <decoded-variant.glb>...

Prints one JSON object per variant: symmetric sampled distance (area-weighted samples on each
surface against the other) and triangle counts. World transforms are applied.
"""

import gc
import json
import sys
from pathlib import Path

import numpy as np
import trimesh
from scipy.spatial import cKDTree

from references import surface_distance


def load_mm(path):
    scene = trimesh.load(path, force="scene", process=False, skip_materials=True)
    parts = []
    for node in scene.graph.nodes_geometry:
        transform, name = scene.graph[node]
        geometry = scene.geometry[name].copy()
        geometry.apply_transform(transform)
        parts.append(geometry)
    mesh = trimesh.util.concatenate(parts)
    return trimesh.Trimesh(mesh.vertices * 1000.0, mesh.faces, process=False)


def closest(mesh, points):
    """Point-to-surface distance: exact for small meshes; for dense ones, over the nearest centroids."""
    if len(mesh.faces) < 100_000:
        return surface_distance(mesh, points)
    tree = cKDTree(mesh.triangles_center)
    k = min(48, len(mesh.faces))
    _, candidates = tree.query(points, k=k)
    candidates = candidates.reshape(len(points), k)
    best = np.full(len(points), np.inf)
    for column in range(k):
        triangles = mesh.triangles[candidates[:, column]]
        nearest = trimesh.triangles.closest_point(triangles, points)
        best = np.minimum(best, np.linalg.norm(nearest - points, axis=1))
    return best


def main():
    source = load_mm(sys.argv[1])
    source_samples = trimesh.sample.sample_surface(source, 20000, seed=5)[0]
    for name in sys.argv[2:]:
        gc.collect()
        variant = load_mm(name)
        samples = trimesh.sample.sample_surface(variant, 20000, seed=5)[0]
        forward = closest(source, samples)
        backward = closest(variant, source_samples)
        both = np.r_[forward, backward]
        print(json.dumps({
            "file": Path(name).name,
            "source_triangles": int(len(source.faces)),
            "triangles": int(len(variant.faces)),
            "diagonal_mm": round(float(np.linalg.norm(source.extents)), 3),
            "deviation_mm": {"mean": float(both.mean()), "p99": float(np.percentile(both, 99)), "max": float(both.max())},
        }))


if __name__ == "__main__":
    main()
