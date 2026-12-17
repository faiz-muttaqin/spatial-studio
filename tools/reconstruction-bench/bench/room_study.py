"""Synthetic rooms for scoring Spatial Studio's room proposal: two shapes, several seeds, two world frames.

usage: room_study.py prepare DIR [--seeds N]   scenes and capture bundles under DIR
       room_study.py score DIR                 one JSON line per file in DIR/proposals, named <room>@<evidence>.json

Each scan is exported twice: as generated, with walls along the world axes, and with the world turned 23 degrees
and shifted. The images and depth are the same, so a difference between the two is the proposal depending on
where the world axes happen to point.
"""
import argparse
import json
import subprocess
import sys
from pathlib import Path

import numpy as np

import rooms

BENCH = Path(__file__).resolve().parent
FRAMES = {"aligned": (0.0, (0.0, 0.0)), "turned": (23.0, (-1.7, 0.9))}


def move(meta, yaw_deg, shift):
    c, s = np.cos(np.radians(yaw_deg)), np.sin(np.radians(yaw_deg))
    t = np.eye(4)
    t[:3, :3] = [[c, 0, s], [0, 1, 0], [-s, 0, c]]
    t[[0, 2], 3] = shift
    out = json.loads(json.dumps(meta))
    for f in out["frames"]:
        for key in ("pose", "true_pose"):
            f[key] = (t @ np.array(f[key])).tolist()
    out["outline"] = [[c * x + s * z + shift[0], -s * x + c * z + shift[1]] for x, z in meta["outline"]]
    out["dims"] = {"height": meta["dims"]["height"]}
    return out


def run(script, *args):
    subprocess.run([sys.executable, str(BENCH / script), *map(str, args)], check=True, capture_output=True)


def prepare(root, seeds):
    for shape in ("box", "lshape"):
        for seed in range(11, 11 + seeds):
            src = root / "scans" / f"{shape}-{seed}"
            run("synthetic.py", src, "--shape", shape, "--seed", seed)
            meta = json.loads((src / "scene.json").read_text())
            for frame, (yaw, shift) in FRAMES.items():
                scene = root / "scenes" / f"{shape}-{seed}-{frame}"
                scene.mkdir(parents=True, exist_ok=True)
                for sub in ("rgb", "depth", "conf", "gt"):
                    if not (scene / sub).exists():
                        (scene / sub).symlink_to(Path("../../scans") / src.name / sub)
                (scene / "scene.json").write_text(json.dumps(move(meta, yaw, shift) | {"name": scene.name}))
                run("to_bundle.py", scene, root / "bundles" / scene.name)
            print(shape, seed, flush=True)


def score(root):
    for path in sorted((root / "proposals").glob("*.json")):
        name, evidence = path.stem.split("@")
        shape, seed, frame = name.split("-")
        scene = json.loads((root / "scenes" / name / "scene.json").read_text())
        text = path.read_text().strip()
        row = dict(shape=shape, seed=int(seed), frame=frame, evidence=evidence)
        if not text:
            print(json.dumps(row | dict(error="baseline.ts produced no output")))
            continue
        p = json.loads(text.splitlines()[-1])
        print(json.dumps(row | dict(method=p["method"]) | rooms.score(scene["outline"], scene["dims"]["height"], p["polygon"], p["height"])))


if __name__ == "__main__":
    a = argparse.ArgumentParser()
    a.add_argument("step", choices=["prepare", "score"])
    a.add_argument("dir", type=Path)
    a.add_argument("--seeds", type=int, default=12)
    o = a.parse_args()
    prepare(o.dir, o.seeds) if o.step == "prepare" else score(o.dir)
