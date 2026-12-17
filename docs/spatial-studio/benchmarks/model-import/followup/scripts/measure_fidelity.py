#!/usr/bin/env python3
"""Compare a converted mesh with a reference solid. Prints one JSON object.

Everything is compared in millimetres, Z up, in the drawing's absolute coordinates.

    measure_fidelity.py <output.glb|output.stl> <reference.json> [options]

The reference JSON names either an exact mesh (from acis_truth.py) or an analytic solid; see
references.py. --frame describes how to bring the output into the common frame:
  gltf   metres, Y up (glTF convention)
  raw    drawing units, Z up (STL written by a CAD tool)
--offset-mm x,y,z is added afterwards, for converters that subtract $INSBASE.
Only triangles inside the reference bounds (grown by --margin-mm) are scored, so a whole
drawing can be compared against one of its solids.
"""

import argparse
import json
import sys
from pathlib import Path

import numpy as np
import trimesh

import references


def load_triangles(path, frame, metres_per_unit, offset):
    loaded = trimesh.load(path, force="scene", process=False)
    parts = []
    for node in loaded.graph.nodes_geometry:
        transform, name = loaded.graph[node]
        geometry = loaded.geometry[name]
        if not isinstance(geometry, trimesh.Trimesh) or not len(geometry.faces):
            continue
        points = trimesh.transformations.transform_points(geometry.vertices, transform)
        triangles = points[geometry.faces]
        if np.linalg.det(transform[:3, :3]) < 0:
            triangles = triangles[:, ::-1]
        parts.append(triangles)
    if not parts:
        return np.zeros((0, 3, 3))
    triangles = np.concatenate(parts).astype(np.float64)
    if frame == "gltf":
        triangles = triangles[:, :, [0, 2, 1]] * [1, -1, 1] * 1000.0
    else:
        triangles = triangles * (metres_per_unit * 1000.0)
    return triangles + offset


def topology(triangles, tolerance):
    keys = np.round(triangles.reshape(-1, 3) / tolerance).astype(np.int64)
    _, first, inverse = np.unique(keys, axis=0, return_index=True, return_inverse=True)
    faces = inverse.reshape(-1, 3)
    good = (faces[:, 0] != faces[:, 1]) & (faces[:, 1] != faces[:, 2]) & (faces[:, 2] != faces[:, 0])
    faces = faces[good]
    edges = np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]])
    _, counts = np.unique(np.sort(edges, axis=1), axis=0, return_counts=True)
    directed = {tuple(e) for e in edges.tolist()}
    unmatched = sum(1 for a, b in directed if (b, a) not in directed)
    return {
        "degenerate_triangles": int((~good).sum()),
        "boundary_edges": int((counts == 1).sum()),
        "non_manifold_edges": int((counts > 2).sum()),
        "inconsistent_winding_edges": int(max(0, unmatched - (counts == 1).sum())),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("output")
    parser.add_argument("reference")
    parser.add_argument("--frame", choices=["gltf", "raw"], required=True)
    parser.add_argument("--offset-mm", default="0,0,0")
    parser.add_argument("--margin-mm", type=float, default=2.0)
    parser.add_argument("--samples", type=int, default=20000)
    args = parser.parse_args()

    reference = references.load(Path(args.reference))
    offset = np.array([float(x) for x in args.offset_mm.split(",")])
    result = {"output": Path(args.output).name, "reference": reference.name}
    path = Path(args.output)
    if not path.exists() or not path.stat().st_size:
        print(json.dumps({**result, "status": "no-output"}))
        return
    try:
        triangles = load_triangles(path, args.frame, reference.metres_per_unit, offset)
    except Exception as error:
        print(json.dumps({**result, "status": "unreadable", "error": f"{type(error).__name__}: {error}"}))
        return
    result["output_triangles_total"] = int(len(triangles))
    low, high = reference.bounds_mm
    if len(triangles):
        inside = ((triangles >= low - args.margin_mm) & (triangles <= high + args.margin_mm)).all((1, 2))
        triangles = triangles[inside]
    result["output_triangles_scored"] = int(len(triangles))
    if not len(triangles):
        print(json.dumps({**result, "status": "solid-missing"}))
        return

    size = high - low
    origin = (low + high) / 2
    centred = triangles - origin
    a, b, c = centred[:, 0], centred[:, 1], centred[:, 2]
    volume = float(np.einsum("ij,ij->i", a, np.cross(b, c)).sum() / 6)
    bounds_error = np.abs(np.r_[triangles.min((0, 1)) - low, triangles.max((0, 1)) - high])
    result.update(topology(triangles, tolerance=1e-2))

    rng = np.random.default_rng(7)
    mesh = trimesh.Trimesh(centred.reshape(-1, 3), np.arange(len(centred) * 3).reshape(-1, 3), process=False)
    samples, _ = trimesh.sample.sample_surface(mesh, args.samples, seed=7)
    samples = np.concatenate([samples, mesh.vertices[rng.permutation(len(mesh.vertices))[: args.samples]]])
    to_reference = reference.distance_mm(samples + origin)
    reference_samples = reference.sample_mm(args.samples) - origin
    to_output = references.surface_distance(mesh, reference_samples)

    result.update(
        status="scored",
        reference_size_mm=[round(x, 4) for x in size.tolist()],
        max_bounds_error_mm=float(bounds_error.max()),
        output_to_reference_mm={"max": float(to_reference.max()), "p99": float(np.percentile(to_reference, 99))},
        reference_to_output_mm={"max": float(to_output.max()), "p99": float(np.percentile(to_output, 99))},
        signed_volume_mm3=volume,
    )
    if reference.volume_mm3:
        result["reference_volume_mm3"] = reference.volume_mm3
        result["volume_error_pct"] = (abs(volume) - reference.volume_mm3) / reference.volume_mm3 * 100
        result["outward_winding"] = bool(volume > 0)
    print(json.dumps(result))


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).parent))
    main()
