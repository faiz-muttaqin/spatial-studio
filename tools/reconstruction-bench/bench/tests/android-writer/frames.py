"""Prepare the input of Driver.kt: six frames of the synthetic room as the Android recorder would leave them on disk.

usage: frames.py OUT
OUT/session gets JPEGs and raw depth; OUT/frames.tsv lists them; OUT/expected.json is what a reader must get back.
"""
import hashlib
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import cv2
import numpy as np

sys.path.insert(0, "/bench")
from scene import FLIP, Scene, scale_k  # noqa: E402

out = Path(sys.argv[1])
session = out / "session"
(session / "keyframes").mkdir(parents=True)
(session / "depth").mkdir()
with tempfile.TemporaryDirectory() as tmp:
    subprocess.run([sys.executable, "/bench/synthetic.py", f"{tmp}/room", "--frames", "6"], check=True, capture_output=True)
    s = Scene(f"{tmp}/room")
    rows, expected = [], []
    for i, f in enumerate(s.frames):
        name = f"kf-{i + 1:04d}"
        wh = (320, 180)
        image = cv2.resize(cv2.cvtColor(s.rgb(f), cv2.COLOR_RGB2BGR), wh, interpolation=cv2.INTER_AREA)
        cv2.imwrite(str(session / "keyframes" / f"{name}.jpg"), image, [cv2.IMWRITE_JPEG_QUALITY, 80])
        mm = cv2.imread(str(s.dir / f["depth"]), cv2.IMREAD_UNCHANGED)
        conf = s.conf(f)
        (session / "depth" / f"{name}.u16").write_bytes(mm.astype("<u2").tobytes())
        (session / "depth" / f"{name}.conf.u8").write_bytes(conf.tobytes())
        k = scale_k(f["k"], f["wh"], wh)
        state = "paused" if i == 3 else "tracking"
        kind = "smoothed" if i == 2 else "raw"
        gl = np.array(f["pose"]) @ FLIP
        nums = lambda xs: ",".join(repr(float(x)) for x in xs)  # noqa: E731
        rows.append("\t".join([name, str(1_000_000_000 + i * 500_000_000), "320", "180", "null" if i == 4 else nums(k),
                               nums(gl.flatten(order="F")), state, "160", "90", nums(f["depth_k"]), kind]))
        if state == "tracking" and i != 4:
            expected.append(dict(capture_id=name, k=k, pose=f["pose"], depth_k=f["depth_k"],
                                 provenance="inferred" if kind == "smoothed" else "measured",
                                 depth_sha256=hashlib.sha256(mm.astype("<u2").tobytes()).hexdigest(),
                                 confidence_sha256=hashlib.sha256(conf.tobytes()).hexdigest()))
(out / "frames.tsv").write_text("\n".join(rows) + "\n")
(out / "expected.json").write_text(json.dumps(expected, indent=1) + "\n")
