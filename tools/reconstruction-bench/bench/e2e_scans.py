"""Scans for the keyframe-count benchmark, and the scoring of what comes out of it.

usage: e2e_scans.py prepare HOME     /lab/scenes/e2e/{ipad,arcore}-HOME-N for N in 30, 60, 120, 300
       e2e_scans.py score HOME GLB    score one exported GLB against the home's laser reference

The 300 keyframes are the sharpest frame in each of 300 equal windows of the video, and the smaller scans are
nested subsets of them, so a difference between counts is the count. The ARCore-like scans apply degrade.py's
error model to the iPad depth of the same frames. Every scan of a home is scored against the same 40 laser frames.
"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import cv2
import numpy as np
import open3d as o3d
from scipy.spatial.transform import Rotation

import evaluate
import glb
import provenance as prov
from adapters import interpolate, sharpest
from scene import Scene, write_depth, write_scene

BENCH = Path(__file__).resolve().parent
SCENES = Path("/lab/scenes/e2e")
SUBSETS = {300: lambda i: True, 120: lambda i: i % 5 in (0, 2), 60: lambda i: i % 5 == 0, 30: lambda i: i % 10 == 0}


def rows_of(src):
    def index(name, ext):
        return {float(p.stem.split("_")[1]): p for p in (src / name).glob(f"*.{ext}")}

    def nearest(keys, table, t, tol):
        j = int(np.abs(keys - t).argmin())
        return table[keys[j]] if abs(keys[j] - t) <= tol else None

    traj = np.loadtxt(src / "lowres_wide.traj")
    poses = []
    for r in traj:  # the file stores world-to-camera as axis-angle and translation
        m = np.eye(4)
        m[:3, :3] = Rotation.from_rotvec(r[1:4]).as_matrix()
        m[:3, 3] = r[4:7]
        poses.append(np.linalg.inv(m))
    tables = [index("lowres_depth", "png"), index("confidence", "png"), index("vga_wide_intrinsics", "pincam")]
    keys = [np.array(sorted(t)) for t in tables]
    out = []
    for t, image in sorted(index("vga_wide", "png").items()):
        p = interpolate(traj[:, 0], poses, t, 0.25)
        files = [nearest(k, tb, t, 0.02) for k, tb in zip(keys, tables)]
        if p is not None and None not in files:
            out.append((t, image, *files, p))
    return out


def prepare(home):
    rows = rows_of(Path(f"/lab/datasets/arkit/{home}"))
    if len(rows) < 300:
        raise SystemExit(f"{home} has only {len(rows)} usable frames")
    chosen = sharpest(np.arange(len(rows)), lambda c: cv2.imread(str(rows[c][1])), 300)
    full = SCENES / f"ipad-{home}-300"
    frames = []
    for i, c in enumerate(chosen):
        t, image, depth, conf, cam, pose = rows[c]
        w, h, *k = [float(x) for x in cam.read_text().split()]
        (full / "rgb").mkdir(parents=True, exist_ok=True)
        (full / "conf").mkdir(exist_ok=True)
        cv2.imwrite(str(full / "rgb" / f"{i}.png"), cv2.imread(str(image)))
        mm = cv2.imread(str(depth), cv2.IMREAD_UNCHANGED)
        write_depth(full / "depth" / f"{i}.png", mm / 1000.0)
        level = cv2.imread(str(conf), cv2.IMREAD_UNCHANGED)
        cv2.imwrite(str(full / "conf" / f"{i}.png"), np.array([0, 128, 255], np.uint8)[np.clip(level, 0, 2)])
        sx, sy = mm.shape[1] / w, mm.shape[0] / h
        frames.append(dict(id=str(i), t=t, rgb=f"rgb/{i}.png", k=k, wh=[int(w), int(h)], pose=pose.tolist(), depth=f"depth/{i}.png",
                           conf=f"conf/{i}.png", depth_provenance="measured", depth_wh=[mm.shape[1], mm.shape[0]],
                           depth_k=[k[0] * sx, k[1] * sy, (k[2] + .5) * sx - .5, (k[3] + .5) * sy - .5]))
    write_scene(full, name=full.name, source="arkit", up=[0, 0, 1], frames=frames)
    degraded = SCENES / f"arcore-{home}-300"
    subprocess.run([sys.executable, str(BENCH / "degrade.py"), str(full), str(degraded), "--from", "sensor"], check=True)
    for base in (full, degraded):
        meta = json.loads((base / "scene.json").read_text())
        for n, keep in SUBSETS.items():
            if n == 300:
                continue
            out = SCENES / base.name.replace("-300", f"-{n}")
            out.mkdir(parents=True, exist_ok=True)
            for sub in ("rgb", "depth", "conf"):
                if not (out / sub).exists():
                    (out / sub).symlink_to(Path("..") / base.name / sub)
            subset = [f for i, f in enumerate(meta["frames"]) if keep(i)]
            assert len(subset) == n, (n, len(subset))
            (out / "scene.json").write_text(json.dumps(meta | {"name": out.name, "frames": subset}))
    print(f"{home}: 4 keyframe counts x 2 depth sources")


def score(home, path):
    """The GLB as delivered, brought back into the scan frame, scored like any other mesh."""
    doc, binary = glb.read(path)
    offset = np.array(doc["scenes"][0]["extras"]["scanOffsetM"])
    up = np.array([[1, 0, 0], [0, 0, 1], [0, -1, 0.0]])
    mesh, labels = o3d.geometry.TriangleMesh(), []
    for m in doc["meshes"]:
        prim = m["primitives"][0]
        part = o3d.geometry.TriangleMesh()
        part.vertices = o3d.utility.Vector3dVector((glb.array(doc, binary, prim["attributes"]["POSITION"]) + offset) @ up)
        part.triangles = o3d.utility.Vector3iVector(glb.array(doc, binary, prim["indices"]).reshape(-1, 3).astype(np.int32))
        part.remove_unreferenced_vertices()
        labels.append(np.full(len(part.triangles), prov.BY_NAME[m["name"]], np.uint8))
        mesh += part
    with tempfile.TemporaryDirectory() as tmp:
        ply = f"{tmp}/scored.ply"
        o3d.io.write_triangle_mesh(ply, mesh)
        np.save(prov.faces_path(ply), np.concatenate(labels))
        return evaluate.mesh(Scene(f"/lab/scenes/ark_{home}"), ply, 300000)


if __name__ == "__main__":
    if sys.argv[1] == "prepare":
        prepare(sys.argv[2])
    else:
        print(json.dumps(score(sys.argv[2], sys.argv[3])))
