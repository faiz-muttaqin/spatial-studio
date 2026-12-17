"""Score estimated cameras against reference cameras.

usage: poses.py SCENE POSES.json [--key pose|true_pose]
Reports ATE after a rigid fit (metric scale must be right) and after a similarity fit, whose scale
factor is the metric scale error. Both are shown so an unknown scale is never hidden.
"""
import argparse
import json

import numpy as np

from scene import Scene


def umeyama(a, b, with_scale):
    ma, mb = a.mean(0), b.mean(0)
    u, d, vt = np.linalg.svd((b - mb).T @ (a - ma) / len(a))
    e = np.diag([1, 1, np.sign(np.linalg.det(u @ vt))])
    r = u @ e @ vt
    c = np.trace(np.diag(d) @ e) / (a - ma).var(0).sum() if with_scale else 1.0
    return c, r, mb - c * r @ ma


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("scene")
    p.add_argument("poses")
    p.add_argument("--key", default="pose")
    o = p.parse_args()
    s, est = Scene(o.scene), json.load(open(o.poses))
    f = [x for x in s.frames if x["id"] in est]
    e, g = (np.array(x) for x in ([est[x["id"]] for x in f], [x.get(o.key) or x["pose"] for x in f]))
    out = dict(registered=len(f), frames=len(s.frames))
    for name, scale in (("se3", False), ("sim3", True)):
        c, r, t = umeyama(e[:, :3, 3], g[:, :3, 3], scale)
        err = np.linalg.norm((c * (r @ e[:, :3, 3].T)).T + t - g[:, :3, 3], axis=1)
        out[f"ate_{name}_rmse_m"] = float(np.sqrt((err**2).mean()))
        rot = np.einsum("nij,njk->nik", np.einsum("ij,njk->nik", r, e[:, :3, :3]), g[:, :3, :3].transpose(0, 2, 1))
        out[f"rot_{name}_deg"] = float(np.degrees(np.arccos(np.clip((np.trace(rot, axis1=1, axis2=2) - 1) / 2, -1, 1))).mean())
        if scale:
            out["scale_to_metric"] = float(c)
    print(json.dumps({k: round(v, 5) for k, v in out.items()}))
