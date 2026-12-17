"""Read a Spatial Studio capture bundle (manifest V2) into the benchmark's normalised scene format.

usage: capture.py BUNDLE OUT [--segment largest|all|N]

BUNDLE is one of
  manifest.json + artifacts/<sha256>    artifacts as the studio stores them
  manifest.json + artifacts.json        an Android session folder; artifacts.json maps each hash to a file

OUT receives scene.json with its images and depth maps, and capture.json: what was accepted, what was refused
and why. Benchmark only. The contract is docs/spatial-studio/CAPTURE_CONTRACT.md; the schemas it follows are
packages/core/src/capture/{schema,streams}.ts.

A bundle is untrusted input. Every artifact is checked against its hash before it is parsed, `uri` is compared
and never followed, and nothing is guessed: a keyframe without a pose or intrinsics is refused, not repaired.
Depth frames keep their origin (`kind: raw` is measured, `smoothed` is inferred, anything else unknown).
"""
import argparse
import hashlib
import json
import math
import re
import sys
from collections import Counter
from pathlib import Path

import cv2
import numpy as np

from scene import FLIP

MAX_ARTIFACT_BYTES = 16 * 1024 * 1024
MAX_KEYFRAMES = 300
MAX_LONG_EDGE = 1920
TRACKING_STATES = {"tracking", "paused", "stopped", "none"}
DEPTH_KINDS = {"raw": "measured", "smoothed": "inferred"}
TIMEBASES = {"seconds": 1.0, "milliseconds": 1e-3, "microseconds": 1e-6, "nanoseconds": 1e-9}
SHA256 = re.compile(r"[0-9a-f]{64}")


class BundleError(Exception):
    """The bundle as a whole cannot be read."""


class Refused(Exception):
    """One frame or artifact cannot be used. The message is the reason it is counted under."""


def number(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


def size(x):
    return isinstance(x, int) and not isinstance(x, bool) and x > 0


def intrinsics(value):
    if value is None:
        raise Refused("no_intrinsics")
    if not isinstance(value, dict) or not all(number(value.get(k)) for k in ("fx", "fy", "cx", "cy")):
        raise Refused("bad_intrinsics")
    k = [float(value[x]) for x in ("fx", "fy", "cx", "cy")]
    if k[0] <= 0 or k[1] <= 0 or k[2] < 0 or k[3] < 0:
        raise Refused("bad_intrinsics")
    return k


def matrix(value):
    """A column-major list of 16 numbers as a 4x4 array, or None."""
    if not isinstance(value, list) or len(value) != 16 or not all(number(x) for x in value):
        return None
    return np.array(value, np.float64).reshape(4, 4, order="F")


def rigid(m):
    r = m[:3, :3]
    return np.allclose(m[3], [0, 0, 0, 1], atol=1e-4) and np.allclose(r @ r.T, np.eye(3), atol=5e-3) and np.linalg.det(r) > 0.98


class Store:
    def __init__(self, folder):
        self.root = Path(folder).resolve()
        plan = self.root / "artifacts.json"
        self.paths = None
        if plan.is_file():
            listed = json.loads(plan.read_bytes()).get("artifacts", [])
            self.paths = {}
            for entry in listed:
                path = (self.root / str(entry.get("path", ""))).resolve()
                if not path.is_relative_to(self.root):
                    raise BundleError(f"artifacts.json points outside the bundle: {entry.get('path')!r}")
                self.paths[entry.get("sha256")] = path
        elif not (self.root / "artifacts").is_dir():
            raise BundleError("expected an artifacts/ folder or an artifacts.json beside manifest.json")

    def read(self, pointer):
        if not isinstance(pointer, dict):
            raise Refused("bad_pointer")
        sha = pointer.get("sha256")
        if not isinstance(sha, str) or not SHA256.fullmatch(sha) or pointer.get("uri", f"/api/artifacts/{sha}") != f"/api/artifacts/{sha}":
            raise Refused("bad_pointer")
        path = self.root / "artifacts" / sha if self.paths is None else self.paths.get(sha)
        if path is None or not path.is_file() or not path.resolve().is_relative_to(self.root):
            raise Refused("artifact_missing")
        if path.stat().st_size > MAX_ARTIFACT_BYTES:
            raise Refused("artifact_too_large")
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != sha:
            raise Refused("hash_mismatch")
        if "byteLength" in pointer and pointer["byteLength"] != len(data):
            raise Refused("length_mismatch")
        return data


def frame_transform(frames, frame_id, warnings, kind):
    """A stream's frame as a transform into the root frame, resolved as core's resolveFrameTransform does."""
    out, seen, current = np.eye(4), set(), frame_id
    by_id = {f.get("id"): f for f in frames}
    while current:
        frame = by_id.get(current)
        if frame is None or current in seen:
            warnings.append(f"{kind}: coordinate frame {frame_id!r} is undefined or cyclic; read as capture world")
            return np.eye(4)
        seen.add(current)
        if "transform" in frame:
            m = matrix(frame["transform"])
            if m is None or not rigid(m):
                raise BundleError(f"coordinate frame {current!r} has a transform that is not rigid")
            out = m @ out
        current = frame.get("parentId")
    return out


def index_of(store, stream, key):
    try:
        payload = json.loads(store.read(stream.get("artifact")))
    except Refused as e:
        raise BundleError(f"{stream.get('kind')} index: {e}") from None
    except ValueError:
        raise BundleError(f"{stream.get('kind')} index is not JSON") from None
    entries = payload.get(key) if isinstance(payload, dict) else None
    if not isinstance(entries, list) or not all(isinstance(x, dict) for x in entries):
        raise BundleError(f"{stream.get('kind')} index has no {key} list")
    if key == "frames" and len(entries) > MAX_KEYFRAMES:
        raise BundleError(f"{stream.get('kind')} index lists {len(entries)} frames; the contract allows {MAX_KEYFRAMES}")
    ids = [x.get("id") for x in entries]
    if not all(isinstance(x, str) and x for x in ids) or len(set(ids)) != len(ids):
        raise BundleError(f"{stream.get('kind')} index has missing or duplicate ids")
    return entries


def segments_of(manifest, store, warnings):
    """(timestamp, segment) pairs of the device trajectory, sorted by time."""
    stream = next((s for s in manifest["streams"] if s.get("kind") == "device-motion"), None)
    if stream is None:
        return []
    try:
        payload = stream["inline"] if "inline" in stream else json.loads(store.read(stream.get("artifact")))
        samples = [(float(x["timestamp"]), int(x["segment"])) for x in payload["samples"]]
    except (Refused, ValueError, KeyError, TypeError):
        warnings.append("device-motion could not be read; every keyframe is treated as one tracking segment")
        return []
    return sorted(samples)


def segment_at(samples, t):
    if not samples:
        return 0
    times = [s[0] for s in samples]
    i = int(np.searchsorted(times, t))
    near = [j for j in (i - 1, i) if 0 <= j < len(samples)]
    return samples[min(near, key=lambda j: abs(times[j] - t))][1]


def read_bundle(bundle, out, segment="largest"):
    bundle, out = Path(bundle), Path(out)
    raw = (bundle / "manifest.json").read_bytes()
    if len(raw) > MAX_ARTIFACT_BYTES:
        raise BundleError("manifest.json exceeds 16 MB")
    try:
        manifest = json.loads(raw)
    except ValueError:
        raise BundleError("manifest.json is not JSON") from None
    if not isinstance(manifest, dict) or manifest.get("schemaVersion") != 2:
        raise BundleError(f"only schemaVersion 2 is supported, not {manifest.get('schemaVersion') if isinstance(manifest, dict) else manifest!r}")
    if not isinstance(manifest.get("streams"), list):
        raise BundleError("manifest has no streams list")
    store = Store(bundle)
    warnings = []
    meta = manifest.get("metadata") or {}
    camera = meta.get("camera")
    if camera is None:
        warnings.append("metadata.camera is absent; assuming the contract's OpenGL, image-readout convention")
    elif camera.get("convention") != "opengl" or camera.get("frame") != "image-readout":
        raise BundleError(f"unsupported camera convention {camera!r}")
    frames_decl = manifest.get("coordinateFrames") or []
    streams = {s.get("kind"): s for s in manifest["streams"]}
    clocks = {c.get("id"): TIMEBASES.get(c.get("timebase")) for c in manifest.get("clocks") or []}

    if (out / "scene.json").exists():
        raise BundleError(f"{out} already holds a scene")
    for sub in ("rgb", "depth", "conf"):
        (out / sub).mkdir(parents=True, exist_ok=True)

    rgb_refused, depth_refused = Counter(), Counter()
    accepted, listed_rgb = [], 0
    stream = streams.get("rgb-keyframes")
    seconds = 1e-9
    if stream is None:
        warnings.append("the bundle has no rgb-keyframes stream")
    else:
        seconds = clocks.get(stream.get("clockId")) or 1e-9
        world = frame_transform(frames_decl, stream.get("frameId"), warnings, "rgb-keyframes")
        entries = index_of(store, stream, "frames")
        listed_rgb = len(entries)
        samples = segments_of(manifest, store, warnings)
        for e in entries:
            try:
                state = e.get("trackingState")
                if state not in TRACKING_STATES:
                    raise Refused("bad_tracking_state")
                if state != "tracking":
                    raise Refused(f"tracking_{state}")
                if e.get("pose") is None:
                    raise Refused("no_pose")
                pose = matrix(e["pose"])
                if pose is None or not rigid(pose):
                    raise Refused("pose_not_rigid")
                k = intrinsics(e.get("intrinsics"))
                w, h, t = e.get("width"), e.get("height"), e.get("timestamp")
                if not size(w) or not size(h) or max(w, h) > MAX_LONG_EDGE or not number(t) or t < 0:
                    raise Refused("bad_frame_fields")
                data = store.read(e.get("image"))
                image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION)
                if image is None:
                    raise Refused("image_undecodable")
                if image.shape[:2] != (h, w):
                    raise Refused("image_size_mismatch")
            except Refused as reason:
                rgb_refused[str(reason)] += 1
                continue
            accepted.append(dict(source=e["id"], t=float(t), k=k, wh=[w, h], data=data, segment=segment_at(samples, t),
                                 pose=world @ pose @ FLIP))

    found = Counter(f["segment"] for f in accepted)
    if segment != "all" and found:
        keep = found.most_common(1)[0][0] if segment == "largest" else int(segment)
        rgb_refused["other_tracking_segment"] += sum(n for s_, n in found.items() if s_ != keep)
        accepted = [f for f in accepted if f["segment"] == keep]
    elif len(found) > 1:
        warnings.append(f"{len(found)} tracking segments were combined on request; nothing shows they share a frame")
    accepted.sort(key=lambda f: f["t"])
    by_source = {}
    frames = []
    for i, f in enumerate(accepted):
        name = f"rgb/{i}.jpg"
        (out / name).write_bytes(f["data"])
        frame = dict(id=str(i), capture_id=f["source"], t=f["t"] * seconds, segment=f["segment"], rgb=name,
                     k=f["k"], wh=f["wh"], pose=f["pose"].tolist())
        frames.append(frame)
        by_source[f["source"]] = frame

    listed_depth, by_origin = 0, Counter()
    stream = streams.get("depth-keyframes")
    if stream is None:
        warnings.append("the bundle has no depth-keyframes stream")
    else:
        entries = index_of(store, stream, "frames")
        listed_depth = len(entries)
        for e in entries:
            frame = by_source.get(e.get("rgbKeyframeId"))
            try:
                if frame is None:
                    raise Refused("no_usable_rgb_keyframe")
                if "depth" in frame:
                    raise Refused("second_depth_for_one_keyframe")
                k = intrinsics(e.get("intrinsics"))
                w, h = e.get("width"), e.get("height")
                if not size(w) or not size(h) or w * h > 1_000_000:
                    raise Refused("bad_frame_fields")
                data = store.read(e.get("depth"))
                if len(data) != w * h * 2:
                    raise Refused("depth_size_mismatch")
            except Refused as reason:
                depth_refused[str(reason)] += 1
                continue
            name = f"{frame['id']}.png"
            cv2.imwrite(str(out / "depth" / name), np.frombuffer(data, "<u2").reshape(h, w))
            origin = DEPTH_KINDS.get(e.get("kind"), "unknown")
            frame.update(depth=f"depth/{name}", depth_k=k, depth_wh=[w, h], depth_provenance=origin)
            by_origin[origin] += 1
            if e.get("confidence") is not None:
                try:
                    conf = store.read(e["confidence"])
                    if len(conf) != w * h:
                        raise Refused("confidence_size_mismatch")
                except Refused as reason:
                    depth_refused[f"confidence_dropped:{reason}"] += 1
                else:
                    cv2.imwrite(str(out / "conf" / name), np.frombuffer(conf, np.uint8).reshape(h, w))
                    frame["conf"] = f"conf/{name}"

    planes = {}
    stream = streams.get("plane-set")
    if stream is not None:
        world = frame_transform(frames_decl, stream.get("frameId"), warnings, "plane-set")
        for p in index_of(store, stream, "planes"):
            m = matrix(p.get("centerPose"))
            if m is None or p.get("subsumedBy") or p.get("orientation") not in ("horizontal-up", "horizontal-down"):
                continue
            planes.setdefault(p["orientation"], []).append(round(float((world @ m)[1, 3]), 4))

    device = meta.get("device") or {}
    scene = dict(name=out.name, source="capture-v2", up=[0, 1, 0], frames=frames,
                 capture=dict(sessionId=manifest.get("sessionId"), provider=meta.get("provider"),
                              device={x: device.get(x) for x in ("manufacturer", "model")},
                              manifest_sha256=hashlib.sha256(raw).hexdigest(),
                              floor_y=min(planes.get("horizontal-up", []), default=None),
                              ceiling_y=max(planes.get("horizontal-down", []), default=None)))
    report = dict(keyframes=dict(listed=listed_rgb, accepted=len(frames), refused=dict(+rgb_refused)),
                  depth=dict(listed=listed_depth, accepted=sum(by_origin.values()), by_provenance=dict(by_origin), refused=dict(+depth_refused)),
                  segments={str(k_): v for k_, v in sorted(found.items())}, warnings=warnings)
    (out / "scene.json").write_text(json.dumps(scene))
    (out / "capture.json").write_text(json.dumps(report, indent=1))
    return report


if __name__ == "__main__":
    a = argparse.ArgumentParser()
    a.add_argument("bundle")
    a.add_argument("out")
    a.add_argument("--segment", default="largest")
    o = a.parse_args()
    try:
        print(json.dumps(read_bundle(o.bundle, o.out, o.segment)))
    except (BundleError, FileNotFoundError) as e:
        sys.exit(f"cannot read {o.bundle}: {e}")
