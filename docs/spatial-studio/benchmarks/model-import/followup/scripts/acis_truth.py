#!/usr/bin/env python3
"""Ground truth for the ACIS solids in AutoCAD-authored DXF files.

Reads the SAT text (R2000, R2004) or SAB blob (R2013, R2018) AutoCAD wrote into the DXF with
ezdxf's ACIS loader, so the reference does not pass through any converter under test. Bodies
made only of planar faces and straight edges are rebuilt exactly (volume, area, bounds, OBJ).
Anything else is inventoried and marked as not exact.

    python3 acis_truth.py <out-dir> <drawing.dxf>...
"""

import json
import os
import sys
from pathlib import Path

os.environ.setdefault("XDG_CACHE_HOME", "/tmp/cache")

import ezdxf
import mapbox_earcut
import numpy as np
from ezdxf import recover
from ezdxf.acis import api as acis

METRES_PER_UNIT = {0: 0.001, 1: 0.0254, 2: 0.3048, 4: 0.001, 5: 0.01, 6: 1.0}


def loop_points(loop):
    points = []
    for coedge in loop.coedges():
        edge = coedge.edge
        if edge.curve.type != "straight-curve":
            raise ValueError(f"edge on {edge.curve.type}")
        vertex = edge.end_vertex if coedge.sense else edge.start_vertex
        points.append(tuple(vertex.point.location))
    return np.array(points, dtype=float)


def triangulate(loops, normal):
    u = np.cross(normal, [1.0, 0, 0] if abs(normal[0]) < 0.9 else [0, 1.0, 0])
    u /= np.linalg.norm(u)
    v = np.cross(normal, u)

    def area(points):
        x, y = points @ u, points @ v
        return 0.5 * float(np.sum(x * np.roll(y, -1) - np.roll(x, -1) * y))

    loops = sorted(loops, key=lambda p: -abs(area(p)))
    points = np.concatenate(loops)
    flat = np.c_[points @ u, points @ v]
    ends = np.cumsum([len(p) for p in loops]).astype(np.uint32)
    triangles = mapbox_earcut.triangulate_float64(flat, ends).reshape(-1, 3)
    out = []
    for a, b, c in triangles:
        facing = np.dot(np.cross(points[b] - points[a], points[c] - points[a]), normal)
        out.append((a, b, c) if facing > 0 else (a, c, b))
    return points, out


def analyse(entity, out_dir, stem):
    kind, handle = entity.dxftype(), entity.dxf.handle
    result = {"kind": kind, "handle": handle, "layer": entity.dxf.layer}
    try:
        bodies = acis.load_dxf(entity)
    except Exception as error:
        return {**result, "exact": False, "reason": f"ezdxf: {type(error).__name__}: {error}"}
    vertices, faces, surfaces, loops_per_face = [], [], {}, []
    try:
        for body in bodies:
            matrix = np.eye(4)
            if not body.transform.is_none:
                matrix = np.array(list(body.transform.matrix.rows()), dtype=float)
            for lump in body.lumps():
                for shell in lump.shells():
                    for face in shell.faces():
                        surfaces[face.surface.type] = surfaces.get(face.surface.type, 0) + 1
                        if face.surface.type != "plane-surface":
                            continue
                        normal = np.array(tuple(face.surface.normal), dtype=float)
                        if face.sense:
                            normal = -normal
                        normal = normal @ matrix[:3, :3]
                        normal /= np.linalg.norm(normal)
                        loops = [loop_points(l) @ matrix[:3, :3] + matrix[3, :3] for l in face.loops()]
                        loops_per_face.append(len(loops))
                        points, triangles = triangulate(loops, normal)
                        base = len(vertices)
                        vertices.extend(points.tolist())
                        faces.extend([base + i for i in t] for t in triangles)
    except Exception as error:
        return {**result, "exact": False, "surfaces": surfaces, "reason": f"{type(error).__name__}: {error}"}
    if set(surfaces) != {"plane-surface"}:
        return {**result, "exact": False, "surfaces": surfaces, "reason": "non-planar faces"}

    v, f = np.array(vertices), np.array(faces)
    a, b, c = v[f[:, 0]], v[f[:, 1]], v[f[:, 2]]
    centre = v.mean(0)
    result.update(
        exact=True,
        faces=len(loops_per_face),
        loops_per_face=loops_per_face,
        surfaces=surfaces,
        bounds_drawing=[v.min(0).tolist(), v.max(0).tolist()],
        area_drawing2=float(np.linalg.norm(np.cross(b - a, c - a), axis=1).sum() / 2),
    )
    if kind == "3DSOLID":
        result["volume_drawing3"] = float(
            np.einsum("ij,ij->i", a - centre, np.cross(b - centre, c - centre)).sum() / 6
        )
    obj = out_dir / f"{stem}-{kind}-{handle}.obj"
    obj.write_text(
        "".join(f"v {x!r} {y!r} {z!r}\n" for x, y, z in vertices)
        + "".join(f"f {i + 1} {j + 1} {k + 1}\n" for i, j, k in faces)
    )
    result["reference_mesh"] = obj.name
    return result


def main():
    out_dir = Path(sys.argv[1])
    for name in sys.argv[2:]:
        source = Path(name)
        stem = f"{source.parent.name}-{source.stem}" if source.parent.name[:1].isdigit() else source.stem
        report = {"source": stem}
        try:
            try:
                doc = ezdxf.readfile(source)
            except ezdxf.DXFError:
                doc, _ = recover.readfile(source)
        except Exception as error:
            report["error"] = f"{type(error).__name__}: {error}"
        else:
            counts = {}
            for entity in doc.modelspace():
                counts[entity.dxftype()] = counts.get(entity.dxftype(), 0) + 1
            insunits = doc.header.get("$INSUNITS", 0)
            report.update(
                dxfversion=doc.dxfversion,
                insunits=insunits,
                metres_per_unit=METRES_PER_UNIT.get(insunits),
                modelspace_counts=counts,
                acis_bodies=[analyse(e, out_dir, stem) for e in doc.modelspace().query("3DSOLID REGION BODY")],
            )
        (out_dir / f"{stem}.json").write_text(json.dumps(report, indent=1))
        for body in report.get("acis_bodies", []):
            print(stem, body["kind"], body["handle"], "exact" if body["exact"] else body.get("reason"),
                  body.get("volume_drawing3"), body.get("bounds_drawing"))


if __name__ == "__main__":
    main()
