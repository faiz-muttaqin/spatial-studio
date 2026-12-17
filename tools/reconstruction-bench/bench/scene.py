"""Normalised scene format shared by every engine, plus geometry helpers.

A scene is a folder with `scene.json`. All poses are OpenCV camera-to-world (x right, y down,
z forward), row-major 4x4, metres. Depth is uint16 millimetres along the optical axis and
confidence is uint8 0-255, as in the Spatial Studio capture contract. Pixel centres are integer
indices with no half-pixel offset, also as in the contract.
"""
import json
from pathlib import Path

import cv2
import numpy as np

FLIP = np.diag([1.0, -1.0, -1.0, 1.0])  # OpenGL camera axes <-> OpenCV camera axes


class Scene:
    def __init__(self, folder):
        self.dir = Path(folder)
        self.meta = json.loads((self.dir / "scene.json").read_text())
        self.frames = self.meta["frames"]
        self.name = self.meta["name"]

    def subset(self, count):
        """Evenly spaced frames, so a smaller keyframe budget still covers the whole path."""
        if count and count < len(self.frames):
            pick = np.linspace(0, len(self.frames) - 1, count).round().astype(int)
            self.frames = [self.frames[i] for i in pick]
        return self

    def rgb(self, f):
        return cv2.cvtColor(cv2.imread(str(self.dir / f["rgb"])), cv2.COLOR_BGR2RGB)

    def depth(self, f, key="depth", min_conf=0, max_depth=1e9):
        d = cv2.imread(str(self.dir / f[key]), cv2.IMREAD_UNCHANGED).astype(np.float32) / 1000.0
        if key == "depth" and min_conf and f.get("conf"):
            d[self.conf(f) < min_conf] = 0
        d[d > max_depth] = 0
        return d

    def conf(self, f):
        return cv2.imread(str(self.dir / f["conf"]), cv2.IMREAD_UNCHANGED)


def scale_k(k, src_wh, dst_wh):
    """Scale intrinsics between sizes under the integer pixel-centre convention."""
    sx, sy = dst_wh[0] / src_wh[0], dst_wh[1] / src_wh[1]
    return [k[0] * sx, k[1] * sy, (k[2] + 0.5) * sx - 0.5, (k[3] + 0.5) * sy - 0.5]


def backproject(depth, k, pose=None, stride=1):
    v, u = np.mgrid[0 : depth.shape[0] : stride, 0 : depth.shape[1] : stride]
    z = depth[::stride, ::stride]
    ok = z > 0
    u, v, z = u[ok], v[ok], z[ok]
    p = np.stack([(u - k[2]) * z / k[0], (v - k[3]) * z / k[1], z], 1)
    return p if pose is None else p @ np.asarray(pose)[:3, :3].T + np.asarray(pose)[:3, 3]


def project(points, k, pose):
    w2c = np.linalg.inv(pose)
    c = points @ w2c[:3, :3].T + w2c[:3, 3]
    z = np.maximum(c[:, 2], 1e-9)
    return c[:, 0] / z * k[0] + k[2], c[:, 1] / z * k[1] + k[3], c[:, 2]


def resample(image, k_src, k_dst, dst_wh, interpolation=cv2.INTER_NEAREST):
    """Warp an image of the same camera centre to other intrinsics and size (no stretching across FoVs)."""
    u, v = np.meshgrid(np.arange(dst_wh[0], dtype=np.float32), np.arange(dst_wh[1], dtype=np.float32))
    mx = (u - k_dst[2]) / k_dst[0] * k_src[0] + k_src[2]
    my = (v - k_dst[3]) / k_dst[1] * k_src[1] + k_src[3]
    return cv2.remap(image, mx.astype(np.float32), my.astype(np.float32), interpolation, borderValue=0)


def sensor_on_rgb(s, f, wh, conf):
    """Sensor depth warped to the RGB camera at size wh; 0 stays missing."""
    k = [f["k"][0] * wh[0] / f["wh"][0], f["k"][1] * wh[1] / f["wh"][1],
         (f["k"][2] + .5) * wh[0] / f["wh"][0] - .5, (f["k"][3] + .5) * wh[1] / f["wh"][1] - .5]
    return resample(s.depth(f, min_conf=conf, max_depth=8.0), f["depth_k"], k, wh), k


def fill(d):
    """PromptDA normalises by the prompt's min and max and expects no holes: nearest valid value."""
    hole = (d <= 0).astype(np.uint8)
    if hole.all():
        return None
    _, lab = cv2.distanceTransformWithLabels(hole, cv2.DIST_L2, 3, labelType=cv2.DIST_LABEL_PIXEL)
    values = np.zeros(lab.max() + 1, np.float32)
    values[lab[hole == 0]] = d[hole == 0]
    return values[lab]


def write_depth(path, metres):
    path.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(path), np.clip(np.nan_to_num(metres) * 1000.0 + 0.5, 0, 65535).astype(np.uint16))


def write_scene(folder, **meta):
    Path(folder).mkdir(parents=True, exist_ok=True)
    (Path(folder) / "scene.json").write_text(json.dumps(meta))
