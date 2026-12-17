#!/usr/bin/env python3
"""Summarise GLB files without any 3D library: one JSON object per file, one per line.

World bounds come from POSITION accessor min/max under each node's transform (rest pose).
Sizes are in glTF units (metres), axes as stored (Y up).
"""

import json
import struct
import sys
from pathlib import Path

import numpy as np


def node_matrix(node):
    if "matrix" in node:
        return np.array(node["matrix"], float).reshape(4, 4).T
    x, y, z, w = node.get("rotation", [0, 0, 0, 1])
    rotation = np.array(
        [
            [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
            [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
            [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
        ]
    )
    matrix = np.eye(4)
    matrix[:3, :3] = rotation * np.array(node.get("scale", [1, 1, 1]), float)
    matrix[:3, 3] = node.get("translation", [0, 0, 0])
    return matrix


def image_size(data):
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return list(struct.unpack(">II", data[16:24]))
    if data[:2] == b"\xff\xd8":
        i = 2
        while i + 9 < len(data):
            marker, length = data[i + 1], struct.unpack(">H", data[i + 2 : i + 4])[0]
            if marker in (0xC0, 0xC1, 0xC2):
                h, w = struct.unpack(">HH", data[i + 5 : i + 9])
                return [w, h]
            i += 2 + length
    if data[:4] == b"\xabKTX":
        return list(struct.unpack("<II", data[20:28]))
    return None


def inspect(path):
    raw = Path(path).read_bytes()
    json_length = struct.unpack_from("<I", raw, 12)[0]
    doc = json.loads(raw[20 : 20 + json_length])
    binary = raw[28 + json_length :]
    accessors = doc.get("accessors", [])
    meshes = doc.get("meshes", [])
    nodes = doc.get("nodes", [])
    modes, morph_targets = {}, 0
    triangles_per_mesh = []
    for mesh in meshes:
        count = 0
        for primitive in mesh["primitives"]:
            mode = primitive.get("mode", 4)
            modes[mode] = modes.get(mode, 0) + 1
            morph_targets += len(primitive.get("targets", []))
            if mode == 4:
                index = primitive.get("indices", primitive["attributes"].get("POSITION"))
                count += accessors[index]["count"] // 3 if index is not None else 0
        triangles_per_mesh.append(count)

    low, high = np.full(3, np.inf), np.full(3, -np.inf)
    triangles = draw_calls = 0
    named = []
    origins = {}

    def visit(index, parent, depth):
        nonlocal triangles, draw_calls, low, high
        if depth > 256:
            raise ValueError("node graph too deep")
        node = nodes[index]
        world = parent @ node_matrix(node)
        named.append(node.get("name"))
        if node.get("name"):
            origins[node["name"]] = [round(float(v), 4) + 0.0 for v in world[:3, 3]]
        instances = 1
        instancing = node.get("extensions", {}).get("EXT_mesh_gpu_instancing")
        if instancing:
            instances = accessors[next(iter(instancing["attributes"].values()))]["count"]
        if "mesh" in node:
            mesh = meshes[node["mesh"]]
            triangles += triangles_per_mesh[node["mesh"]] * instances
            draw_calls += len(mesh["primitives"])
            for primitive in mesh["primitives"]:
                accessor = accessors[primitive["attributes"]["POSITION"]]
                if "min" not in accessor:
                    continue
                lo, hi = np.array(accessor["min"], float), np.array(accessor["max"], float)
                if accessor.get("normalized"):
                    divisor = {5120: 127, 5121: 255, 5122: 32767, 5123: 65535}[accessor["componentType"]]
                    lo, hi = lo / divisor, hi / divisor
                corners = np.array([[x, y, z, 1] for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])])
                points = (world @ corners.T).T[:, :3]
                low, high = np.minimum(low, points.min(0)), np.maximum(high, points.max(0))
        for child in node.get("children", []):
            visit(child, world, depth + 1)

    scene = doc.get("scenes", [{}])[doc.get("scene", 0)] if doc.get("scenes") else {}
    for root in scene.get("nodes", []):
        visit(root, np.eye(4), 0)

    images = []
    for image in doc.get("images", []):
        entry = {"mimeType": image.get("mimeType"), "uri": bool(image.get("uri"))}
        if "bufferView" in image:
            view = doc["bufferViews"][image["bufferView"]]
            data = binary[view.get("byteOffset", 0) : view.get("byteOffset", 0) + view["byteLength"]]
            entry["bytes"] = view["byteLength"]
            entry["pixels"] = image_size(data)
        images.append(entry)

    materials = [
        {
            "name": m.get("name"),
            "alphaMode": m.get("alphaMode", "OPAQUE"),
            "extensions": sorted(m.get("extensions", {})),
            "baseColorFactor": [round(v, 3) for v in m.get("pbrMetallicRoughness", {}).get("baseColorFactor", [1, 1, 1, 1])],
            "metallic": m.get("pbrMetallicRoughness", {}).get("metallicFactor", 1),
            "roughness": round(m.get("pbrMetallicRoughness", {}).get("roughnessFactor", 1), 3),
        }
        for m in doc.get("materials", [])
    ]
    animations = [
        {
            "name": a.get("name"),
            "channels": sorted(
                f'{nodes[c["target"]["node"]].get("name")}.{c["target"]["path"]}'
                for c in a["channels"]
                if "node" in c["target"]
            ),
        }
        for a in doc.get("animations", [])
    ]
    size = (high - low) if np.isfinite(low).all() else None
    return {
        "file": Path(path).name,
        "bytes": len(raw),
        "size_m": None if size is None else [round(float(v), 6) for v in size],
        "triangles": int(triangles),
        "draw_calls": draw_calls,
        "nodes": len(nodes),
        "meshes": len(meshes),
        "node_names": sorted(n for n in named if n) if len(named) <= 40 else len(named),
        "node_origins_m": origins if len(named) <= 40 else None,
        "primitive_modes": modes,
        "morph_targets": morph_targets,
        "materials": materials if len(materials) <= 20 else len(materials),
        "images": images,
        "animations": animations,
        "extensions_used": sorted(doc.get("extensionsUsed", [])),
        "extensions_required": sorted(doc.get("extensionsRequired", [])),
    }


if __name__ == "__main__":
    for name in sys.argv[1:]:
        try:
            print(json.dumps(inspect(name)))
        except Exception as error:
            print(json.dumps({"file": Path(name).name, "error": f"{type(error).__name__}: {error}"}))
