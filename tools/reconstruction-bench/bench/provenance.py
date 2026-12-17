"""Where each triangle of a reconstruction came from.

measured  fused only from depth the capture provider reported as sensor depth (a declared range factor may
          have been applied). On an iPad this is ARKit scene depth, which Apple densifies before we see it.
inferred  exists only because something estimated depth: a model, interpolation, or ARCore's smoothed depth.
unknown   fused from depth whose origin nobody declared. Never promoted to either of the other two.
"""
import json
from pathlib import Path

import numpy as np

UNKNOWN, INFERRED, MEASURED = 0, 1, 2
NAMES = ("unknown", "inferred", "measured")
BY_NAME = {name: i for i, name in enumerate(NAMES)}
PRIORITY = (MEASURED, INFERRED, UNKNOWN)


def declared(folder):
    """What a depth folder says about itself. A folder that says nothing is unknown, on the RGB grid."""
    path = Path(folder) / "provenance.json"
    d = json.loads(path.read_text()) if path.exists() else {}
    label = BY_NAME[d.get("provenance", "unknown")]
    grid = d.get("grid", "rgb")
    if grid not in ("rgb", "sensor"):
        raise ValueError(f"{path}: grid must be rgb or sensor, not {grid!r}")
    if label == MEASURED:
        raise ValueError(f"{path}: a derived depth folder cannot declare itself measured")
    return label, grid, d


def declare(folder, provenance, grid, **details):
    Path(folder).mkdir(parents=True, exist_ok=True)
    (Path(folder) / "provenance.json").write_text(json.dumps(dict(provenance=provenance, grid=grid, **details)))


def faces_path(mesh_path):
    return Path(f"{mesh_path}.faces.npy")


def load_faces(mesh_path, count):
    """Per-triangle labels stored beside a mesh. No sidecar means unknown; a stale one is an error."""
    path = faces_path(mesh_path)
    if not path.exists():
        return np.full(count, UNKNOWN, np.uint8)
    labels = np.load(path)
    if labels.shape != (count,) or labels.dtype != np.uint8 or (labels > MEASURED).any():
        raise ValueError(f"{path} does not describe the {count} triangles of {mesh_path}")
    return labels


def summary(vertices, faces, labels):
    a, b, c = (vertices[faces[:, i]].astype(np.float64) for i in range(3))
    area = np.linalg.norm(np.cross(b - a, c - a), axis=1) / 2
    return {NAMES[k]: dict(triangles=int((labels == k).sum()), areaM2=round(float(area[labels == k].sum()), 3))
            for k in PRIORITY if (labels == k).any()}
