"""A minimal GLB writer: shared vertex data, one named node per provenance class. numpy only."""
import json
import struct
from pathlib import Path

import numpy as np


def write(path, vertices, normals, faces, labels, names, extras, uv=None, jpeg=None, colors=None):
    views, accessors, blobs = [], [], []

    def add(data, target=None):
        offset = sum(len(b) for b in blobs)
        blobs.append(data + b"\0" * (-len(data) % 4))
        views.append(dict(buffer=0, byteOffset=offset, byteLength=len(data), **({"target": target} if target else {})))
        return len(views) - 1

    def accessor(array, component, kind, target, **more):
        accessors.append(dict(bufferView=add(np.ascontiguousarray(array).tobytes(), target), componentType=component,
                              count=len(array), type=kind, **more))
        return len(accessors) - 1

    v = np.asarray(vertices, "<f4")
    attributes = {"POSITION": accessor(v, 5126, "VEC3", 34962, min=v.min(0).tolist(), max=v.max(0).tolist()),
                  "NORMAL": accessor(np.asarray(normals, "<f4"), 5126, "VEC3", 34962)}
    if uv is not None:
        attributes["TEXCOORD_0"] = accessor(np.asarray(uv, "<f4"), 5126, "VEC2", 34962)
    if colors is not None:
        rgba = np.concatenate([np.asarray(colors, np.uint8), np.full((len(colors), 1), 255, np.uint8)], 1)
        attributes["COLOR_0"] = accessor(rgba, 5121, "VEC4", 34962, normalized=True)
    meshes, nodes = [], []
    for value in sorted(set(np.asarray(labels).tolist()), reverse=True):
        indices = accessor(np.asarray(faces)[labels == value].astype("<u4").reshape(-1), 5125, "SCALAR", 34963)
        tag = {"provenance": names[value]}
        meshes.append(dict(name=names[value], primitives=[dict(attributes=attributes, indices=indices, material=0, extras=tag)]))
        nodes.append(dict(name=names[value], mesh=len(meshes) - 1, extras=tag))
    pbr = dict(metallicFactor=0, roughnessFactor=1)
    doc = dict(asset=dict(version="2.0", generator="spatial-studio reconstruction-bench"), scene=0,
               scenes=[dict(nodes=list(range(len(nodes))), extras=extras)], nodes=nodes, meshes=meshes,
               materials=[dict(pbrMetallicRoughness=pbr, doubleSided=True)], accessors=accessors, bufferViews=views)
    if jpeg is not None:
        doc["images"] = [dict(bufferView=add(jpeg), mimeType="image/jpeg")]
        doc["samplers"] = [{}]
        doc["textures"] = [dict(source=0, sampler=0)]
        pbr["baseColorTexture"] = dict(index=0)
    binary = b"".join(blobs)
    doc["buffers"] = [dict(byteLength=len(binary))]
    head = json.dumps(doc, separators=(",", ":")).encode()
    head += b" " * (-len(head) % 4)
    with open(path, "wb") as out:
        out.write(struct.pack("<III", 0x46546C67, 2, 28 + len(head) + len(binary)))
        out.write(struct.pack("<II", len(head), 0x4E4F534A) + head)
        out.write(struct.pack("<II", len(binary), 0x004E4942) + binary)


def read(path):
    """The JSON document and binary chunk of a GLB, for tests and scoring."""
    data = Path(path).read_bytes()
    n = struct.unpack("<I", data[12:16])[0]
    return json.loads(data[20 : 20 + n]), data[28 + n :]


def array(doc, binary, index):
    a = doc["accessors"][index]
    view = doc["bufferViews"][a["bufferView"]]
    dtype = {5121: "u1", 5125: "<u4", 5126: "<f4"}[a["componentType"]]
    width = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[a["type"]]
    out = np.frombuffer(binary, dtype, a["count"] * width, view["byteOffset"])
    return out.reshape(a["count"], width) if width > 1 else out
