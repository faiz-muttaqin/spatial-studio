"""Checks that the harness measures what it says: camera conventions, scaling, pose fits and scoring.

usage: lab.sh python /bench/selftest.py      (no dataset needed, under a minute)
"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np

from evaluate import depth, room_dims
from poses import umeyama
from scene import Scene, backproject, project, resample, scale_k

rng = np.random.default_rng(0)
run = lambda *a: subprocess.run([sys.executable, *map(str, a)], check=True, capture_output=True, text=True).stdout  # noqa: E731

# Project and back-project are inverse under a rotated, translated camera.
k, pose = [400.0, 410.0, 160.0, 118.0], np.eye(4)
pose[:3, :3] = np.linalg.qr(rng.normal(size=(3, 3)))[0]
pose[:3, :3] *= np.sign(np.linalg.det(pose[:3, :3]))
pose[:3, 3] = [1, -2, 3]
d = rng.uniform(1, 4, (240, 320)).astype(np.float32)
u, v, z = project(backproject(d, k, pose), k, pose)
gv, gu = np.mgrid[0:240, 0:320]
assert np.abs(u - gu.ravel()).max() < 1e-3 and np.abs(v - gv.ravel()).max() < 1e-3 and np.abs(z - d.ravel()).max() < 1e-4

# Scaling intrinsics down and up returns them, and resampling a plane keeps its depth.
assert np.allclose(scale_k(scale_k(k, (320, 240), (160, 120)), (160, 120), (320, 240)), k)
plane = np.full((240, 320), 2.0, np.float32)
assert np.allclose(resample(plane, k, scale_k(k, (320, 240), (160, 120)), (160, 120))[2:-2, 2:-2], 2.0)

# A similarity fit recovers a known scale and leaves no residual.
a = rng.normal(size=(30, 3))
c, r, t = umeyama(a, 1.7 * a @ pose[:3, :3].T + [4, 5, 6], True)
assert abs(c - 1.7) < 1e-9 and np.allclose(c * a @ r.T + t, 1.7 * a @ pose[:3, :3].T + [4, 5, 6])

with tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp)
    run("/bench/synthetic.py", tmp / "s", "--frames", 60)
    s = Scene(tmp / "s")
    # Perfect depth scores zero error; a 2 % stretch is reported as a 2 % scale error, not hidden by a fit.
    for factor in (1.0, 1.02):
        out = tmp / f"x{factor}"
        out.mkdir()
        for f in s.frames:
            np.save(out / f"{f['id']}.npy", s.depth(f, "gt") * factor)
        e = depth(s, str(out))
        assert abs(e["scale_error"] - (factor - 1)) < 1e-3, e
        assert e["mae"] < (0.002 if factor == 1 else 0.08), e
    # Fusing perfect depth reproduces the room within a centimetre and 1 cm median accuracy.
    run("/bench/fuse.py", tmp / "s", tmp / "m.ply", "--depth", "gt")
    m = json.loads(run("/bench/evaluate.py", "mesh", tmp / "s", tmp / "m.ply"))
    assert max(abs(m[x]) for x in ("dim_width", "dim_length", "dim_height")) < 0.01 and m["acc_median"] < 0.01 and m["f_5cm"] > 0.9, m
    # The exact room corners alone measure as the room.
    box = rng.uniform(0, 1, (60000, 3)) * [5.2, 2.6, 3.8]
    face = rng.integers(0, 6, len(box))
    box[np.arange(len(box)), face % 3] = np.where(face < 3, 0, np.array([5.2, 2.6, 3.8])[face % 3])
    dims = room_dims(box, [0, 1, 0])
    assert np.allclose(sorted(dims.values()), [2.6, 3.8, 5.2], atol=0.01), dims
print("selftest passed")
