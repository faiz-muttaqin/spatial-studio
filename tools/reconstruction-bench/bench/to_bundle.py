"""Export a normalised scene as a Spatial Studio capture bundle (contract v2): manifest plus artifacts by hash.

usage: to_bundle.py SCENE OUT [--cloud MESH.ply] [--depth DIR]
--depth replaces the sensor depth with an engine's depth at 160 px wide, to test refined depth in the
existing room proposal. The provider stays `android-arcore` because that is the layout being tested;
`metadata.warnings` says the data is a converted dataset.
"""
import argparse
import hashlib
import json
from pathlib import Path

import cv2
import numpy as np

from scene import FLIP, Scene, resample, scale_k

a = argparse.ArgumentParser()
a.add_argument("scene")
a.add_argument("out", type=Path)
a.add_argument("--cloud")
a.add_argument("--depth")
o = a.parse_args()
s = Scene(o.scene)
store = o.out / "artifacts"
store.mkdir(parents=True, exist_ok=True)
to_y_up = np.eye(4)
if s.meta["up"] == [0, 0, 1]:
    to_y_up[:3, :3] = [[1, 0, 0], [0, 0, 1], [0, -1, 0]]


def put(data, media):
    h = hashlib.sha256(data).hexdigest()
    (store / h).write_bytes(data)
    return dict(uri=f"/api/artifacts/{h}", sha256=h), dict(byteLength=len(data), mediaType=media)


def pose(f):
    return to_y_up @ np.array(f["pose"]) @ FLIP


def stream(kind, role, payload, frame=True):
    ref, size = put(json.dumps(payload).encode(), "application/json")
    return dict(id=kind, kind=kind, role=role, artifact=dict(id=kind, **ref, **size), clockId="device", **({"frameId": "world"} if frame else {}))


KIND = {"measured": {"kind": "raw"}, "inferred": {"kind": "smoothed"}}  # as the Android writer labels depth frames
rgb, depth, motion = [], [], []
t0 = s.frames[0]["t"]
for f in s.frames:
    t, m = round((f["t"] - t0) * 1e9), pose(f).T.flatten().tolist()
    k = f["k"]
    jpg = cv2.imencode(".jpg", cv2.cvtColor(s.rgb(f), cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 92])[1].tobytes()
    rgb.append(dict(id=f["id"], timestamp=t, image=put(jpg, "image/jpeg")[0], width=f["wh"][0], height=f["wh"][1],
                    intrinsics=dict(zip(("fx", "fy", "cx", "cy"), k)), pose=m, trackingState="tracking"))
    p = pose(f)[:3, 3].tolist()
    motion.append((t, p, m))
    if o.depth:
        npy = Path(o.depth) / f"{f['id']}.npy"
        if not npy.exists():
            continue
        src = np.load(npy)
        wh = (160, round(160 * f["wh"][1] / f["wh"][0]))
        dk = scale_k(k, f["wh"], wh)
        d, c = resample(src, scale_k(k, f["wh"], src.shape[::-1]), dk, wh), None
        c = np.where(d > 0, 255, 0).astype(np.uint8)
    elif f.get("depth"):
        d, dk = s.depth(f), f["depth_k"]
        c = s.conf(f) if f.get("conf") else None
        if d.shape[1] > 256:
            wh = (160, round(160 * d.shape[0] / d.shape[1]))
            small = scale_k(dk, d.shape[::-1], wh)
            d, dk = resample(d, dk, small, wh), small
    else:
        continue
    mm = np.clip(d * 1000 + .5, 0, 65535).astype("<u2")
    depth.append(dict(id=f"d{f['id']}", rgbKeyframeId=f["id"], timestamp=t, width=mm.shape[1], height=mm.shape[0],
                      intrinsics=dict(zip(("fx", "fy", "cx", "cy"), dk)), depth=put(mm.tobytes(), "application/octet-stream")[0],
                      confidence=put(c.tobytes(), "application/octet-stream")[0] if c is not None else None,
                      **KIND.get("inferred" if o.depth else f.get("depth_provenance"), {})))
planes = []
if s.meta.get("dims"):
    # ARCore finds floors and ceilings reliably, so their heights are given. The patches are only 30 cm
    # wide: the room proposal reads a larger floor outline as wall evidence, which would be made up here.
    cx, cz = motion[0][1][0], motion[0][1][2]
    w = d = 0.3
    ring = [[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2]]
    for pid, kind, y, flip in (("floor", "horizontal-up", 0.0, 1), ("ceiling", "horizontal-down", s.meta["dims"]["height"], -1)):
        planes.append(dict(id=pid, orientation=kind, centerPose=[1, 0, 0, 0, 0, flip, 0, 0, 0, 0, flip, 0, cx, y, cz, 1],
                           extent=[w, d], polygon=ring, subsumedBy=None))
streams = [stream("plane-set", "planes", dict(planes=planes))] if planes else []
streams += [stream("rgb-keyframes", "photos", dict(frames=rgb)), stream("depth-keyframes", "depth", dict(frames=depth))]
if o.cloud:
    import open3d as o3d

    pc = o3d.io.read_triangle_mesh(o.cloud).sample_points_uniformly(60000)
    xyz = np.asarray(pc.points) @ to_y_up[:3, :3].T
    streams.append(stream("point-cloud", "pointCloud", dict(coordinateSystem="arcore-world", positions=xyz.round(4).flatten().tolist(),
                                                            colors=np.asarray(pc.colors).round(3).flatten().tolist())))
manifest = dict(schemaVersion=2, sessionId=f"bench-{s.name}", state="ready", clocks=[dict(id="device", timebase="nanoseconds")],
                coordinateFrames=[dict(id="world", convention="arcore-world")], streams=streams,
                metadata=dict(provider="android-arcore", appVersion="reconstruction-bench", device=dict(manufacturer=None, model=None, os=None),
                              createdAt="2026-12-17T00:00:00Z", trackingLossCount=0, warnings=["converted-dataset"],
                              camera=dict(convention="opengl", frame="image-readout", sensorOrientationDeg=0)))
(o.out / "manifest.json").write_text(json.dumps(manifest))
(o.out / "walked.json").write_text(json.dumps([m[1] for m in motion]))
print(json.dumps(dict(rgb=len(rgb), depth=len(depth), bytes=sum(p.stat().st_size for p in store.iterdir()))))
