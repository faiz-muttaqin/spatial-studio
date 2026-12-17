"""Dataset adapters: TUM RGB-D and ARKitScenes to the normalised scene format.

usage: adapters.py {tum,arkit} SRC OUT [--frames N]
"""
import argparse
from pathlib import Path

import cv2
import numpy as np
from scipy.spatial.transform import Rotation, Slerp

from scene import write_depth, write_scene


def pose_from_tq(t, q):
    m = np.eye(4)
    m[:3, :3] = Rotation.from_quat(q).as_matrix()
    m[:3, 3] = t
    return m


def interpolate(times, poses, t, max_gap):
    """Pose at time t, or None when the neighbouring samples are too far apart."""
    i = np.searchsorted(times, t)
    if i == 0 or i == len(times) or times[i] - times[i - 1] > max_gap:
        return None
    a, b = poses[i - 1], poses[i]
    w = (t - times[i - 1]) / (times[i] - times[i - 1])
    m = np.eye(4)
    m[:3, :3] = Slerp([0, 1], Rotation.from_matrix([a[:3, :3], b[:3, :3]]))(w).as_matrix()
    m[:3, 3] = (1 - w) * a[:3, 3] + w * b[:3, 3]
    return m


def sharpest(candidates, read, window):
    """Split candidates into even windows and keep the sharpest image of each, as a phone would."""
    out = []
    for chunk in np.array_split(candidates, min(window, len(candidates))):
        probe = chunk[:: max(1, len(chunk) // 6)]
        score = [cv2.Laplacian(cv2.cvtColor(read(c), cv2.COLOR_BGR2GRAY), cv2.CV_64F).var() for c in probe]
        out.append(probe[int(np.argmax(score))])
    return out


def tum(src, out, n):
    def listing(name):
        return [(float(a), b) for a, b in (line.split()[:2] for line in open(src / name) if line[0] != "#")]

    gt = np.loadtxt(src / "groundtruth.txt")
    poses = [pose_from_tq(r[1:4], r[4:8]) for r in gt]
    depth = listing("depth.txt")
    dt = np.array([d[0] for d in depth])
    k = [517.3, 516.5, 318.6, 255.3]  # freiburg1 colour camera; depth is registered to it
    dist = np.array([0.2624, -0.9531, -0.0054, 0.0026, 1.1633])
    cam = np.array([[k[0], 0, k[2]], [0, k[1], k[3]], [0, 0, 1]])
    m1, m2 = cv2.initUndistortRectifyMap(cam, dist, None, cam, (640, 480), cv2.CV_32FC1)
    rows = []
    for t, name in listing("rgb.txt"):
        j = int(np.abs(dt - t).argmin())
        p = interpolate(gt[:, 0], poses, t, 0.05)
        if p is not None and abs(dt[j] - t) < 0.02:
            rows.append((t, name, depth[j][1], p))
    frames = []
    for i in sharpest(np.arange(len(rows)), lambda c: cv2.imread(str(src / rows[c][1])), n):
        t, name, dname, p = rows[i]
        (out / "rgb").mkdir(parents=True, exist_ok=True)
        cv2.imwrite(str(out / "rgb" / f"{i}.png"), cv2.remap(cv2.imread(str(src / name)), m1, m2, cv2.INTER_LINEAR))
        d = cv2.imread(str(src / dname), cv2.IMREAD_UNCHANGED).astype(np.float32) / 5000.0
        write_depth(out / "depth" / f"{i}.png", cv2.remap(d, m1, m2, cv2.INTER_NEAREST))
        frames.append(dict(id=str(i), t=t, rgb=f"rgb/{i}.png", k=k, wh=[640, 480], pose=p.tolist(),
                           depth=f"depth/{i}.png", depth_k=k, depth_provenance="measured"))
    return dict(frames=frames, up=[0, 0, 1])


def arkit(src, out, n):
    def index(name, ext):
        return {float(p.stem.split("_")[1]): p for p in (src / name).glob(f"*.{ext}")}

    def nearest(table, t, tol):
        keys = np.array(sorted(table))
        j = int(np.abs(keys - t).argmin())
        return table[keys[j]] if abs(keys[j] - t) <= tol else None

    traj = np.loadtxt(src / "lowres_wide.traj")
    poses = []
    for r in traj:  # the file stores world-to-camera as axis-angle and translation
        m = np.eye(4)
        m[:3, :3] = Rotation.from_rotvec(r[1:4]).as_matrix()
        m[:3, 3] = r[4:7]
        poses.append(np.linalg.inv(m))
    low, conf, high = (index(a, "png") for a in ("lowres_depth", "confidence", "highres_depth"))
    rgb, cams = index("vga_wide", "png"), index("vga_wide_intrinsics", "pincam")
    rows = []
    for t in sorted(high):
        p = interpolate(traj[:, 0], poses, t, 0.25)
        files = [nearest(low, t, 0.02), nearest(conf, t, 0.02), nearest(rgb, t, 0.02), nearest(cams, t, 0.02)]
        if p is not None and None not in files:
            rows.append((t, high[t], *files, p))
    frames = []
    for i in sharpest(np.arange(len(rows)), lambda c: cv2.imread(str(rows[c][4])), n):
        t, gt, d, c, image, cam, p = rows[i]
        w, h, *k = [float(x) for x in cam.read_text().split()]
        img = cv2.imread(str(image))
        g = cv2.imread(str(gt), cv2.IMREAD_UNCHANGED)
        for sub in ("rgb", "conf"):
            (out / sub).mkdir(parents=True, exist_ok=True)
        cv2.imwrite(str(out / "rgb" / f"{i}.png"), img)
        low_m = cv2.imread(str(d), cv2.IMREAD_UNCHANGED).astype(np.float32) / 1000
        write_depth(out / "depth" / f"{i}.png", low_m)
        write_depth(out / "gt" / f"{i}.png", cv2.resize(g, (int(w), int(h)), interpolation=cv2.INTER_NEAREST) / 1000.0)
        level = cv2.imread(str(c), cv2.IMREAD_UNCHANGED)
        cv2.imwrite(str(out / "conf" / f"{i}.png"), np.array([0, 128, 255], np.uint8)[np.clip(level, 0, 2)])
        sx, sy = low_m.shape[1] / w, low_m.shape[0] / h
        frames.append(dict(id=str(i), t=t, rgb=f"rgb/{i}.png", k=k, wh=[int(w), int(h)], pose=p.tolist(),
                           depth=f"depth/{i}.png", conf=f"conf/{i}.png", depth_provenance="measured",
                           depth_k=[k[0] * sx, k[1] * sy, (k[2] + .5) * sx - .5, (k[3] + .5) * sy - .5],
                           gt=f"gt/{i}.png", gt_k=k))
    return dict(frames=frames, up=[0, 0, 1])


if __name__ == "__main__":
    a = argparse.ArgumentParser()
    a.add_argument("kind", choices=["tum", "arkit"])
    a.add_argument("src", type=Path)
    a.add_argument("out", type=Path)
    a.add_argument("--frames", type=int, default=60)
    o = a.parse_args()
    meta = globals()[o.kind](o.src, o.out, o.frames)
    write_scene(o.out, name=o.out.name, source=o.kind, **meta)
    print(o.out.name, len(meta["frames"]), "frames")
