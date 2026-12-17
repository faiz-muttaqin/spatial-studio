"""Score a proposed room outline against the real one. Floor area alone cannot tell an L from a rectangle.

usage: rooms.py SCENE PROPOSAL.json      (PROPOSAL.json is what baseline.ts prints)

A room passes when the outline has the right corners, every wall is found with its length within 5 %, the worst
corner is within 15 cm and polygon IoU is at least 0.97. Ceiling height is scored separately, because a
provider can have it right or wrong independently of the outline.
"""
import json
import sys
from pathlib import Path

import cv2
import numpy as np
from scipy.optimize import linear_sum_assignment

PASS = dict(iou=0.97, corner_m=0.15, wall_pct=5.0)


def simplify(poly, merge_m=0.02, collinear_deg=3.0):
    """Drop repeated points and points in the middle of a straight wall: neither is a corner."""
    p = np.asarray(poly, float)
    changed = True
    while changed and len(p) > 3:
        changed = False
        for i in range(len(p)):
            a, b, c = p[i - 1], p[i], p[(i + 1) % len(p)]
            u, w = b - a, c - b
            lu, lw = np.linalg.norm(u), np.linalg.norm(w)
            straight = lu > 0 and lw > 0 and np.degrees(np.arccos(np.clip(u @ w / (lu * lw), -1, 1))) < collinear_deg
            if lu < merge_m or straight:
                p = np.delete(p, i, 0)
                changed = True
                break
    return p


def area(p):
    return abs(np.dot(p[:, 0], np.roll(p[:, 1], -1)) - np.dot(p[:, 1], np.roll(p[:, 0], -1))) / 2


def iou(a, b, cell=0.005):
    lo = np.minimum(a.min(0), b.min(0)) - cell
    size = np.ceil((np.maximum(a.max(0), b.max(0)) - lo) / cell).astype(int) + 2
    masks = []
    for p in (a, b):
        m = np.zeros(size[::-1], np.uint8)
        cv2.fillPoly(m, [np.round((p - lo) / cell * 16).astype(np.int32)], 1, shift=4)
        masks.append(m.astype(bool))
    return float((masks[0] & masks[1]).sum() / max((masks[0] | masks[1]).sum(), 1))


def walls(truth, pred, max_angle_deg=10.0, max_offset_m=0.30):
    """Match each real wall to the parallel proposed wall nearest to it; one proposed wall serves one real wall."""
    t = list(zip(truth, np.roll(truth, -1, 0)))
    q = list(zip(pred, np.roll(pred, -1, 0)))
    cost = np.full((len(t), len(q)), 1e6)
    for i, (a, b) in enumerate(t):
        d = (b - a) / np.linalg.norm(b - a)
        n = np.array([-d[1], d[0]])
        for j, (c, e) in enumerate(q):
            w = e - c
            angle = np.degrees(np.arccos(np.clip(abs(d @ w) / np.linalg.norm(w), 0, 1)))
            offset = abs(n @ ((c + e) / 2 - a))
            along = sorted((d @ (c - a), d @ (e - a)))
            overlap = min(along[1], np.linalg.norm(b - a)) - max(along[0], 0)
            if angle < max_angle_deg and offset < max_offset_m and overlap > 0:
                cost[i, j] = offset + 0.2 * abs(np.linalg.norm(w) - np.linalg.norm(b - a))
    out = []
    for i, j in zip(*linear_sum_assignment(cost)):
        if cost[i, j] < 1e6:
            truth_len, got = np.linalg.norm(t[i][1] - t[i][0]), np.linalg.norm(q[j][1] - q[j][0])
            out.append((abs(got - truth_len), 100 * abs(got - truth_len) / truth_len))
    return out


def score(outline, height, polygon, proposed_height):
    truth = simplify(outline)
    out = dict(proposed=polygon is not None and len(polygon) >= 3, corners_true=len(truth),
               ceiling_error_m=None if proposed_height is None else round(float(proposed_height - height), 3))
    if not out["proposed"]:
        return out | {"pass": False}
    pred = simplify(polygon)
    dist = np.linalg.norm(truth[:, None] - pred[None], axis=2)
    rows, cols = linear_sum_assignment(dist)
    matched = dist[rows, cols][dist[rows, cols] < 0.5]
    w = walls(truth, pred)
    out |= dict(corners=len(pred), corners_missing=len(truth) - len(matched), corners_extra=len(pred) - len(matched),
                corner_mean_m=round(float(matched.mean()), 3) if len(matched) else None,
                corner_max_m=round(float(matched.max()), 3) if len(matched) else None,
                iou=round(iou(truth, pred), 4), area_error_pct=round(float(100 * (area(pred) / area(truth) - 1)), 2),
                walls_true=len(truth), walls_found=len(w),
                wall_max_error_m=round(float(max(x[0] for x in w)), 3) if w else None,
                wall_max_error_pct=round(float(max(x[1] for x in w)), 2) if w else None)
    out["pass"] = bool(out["iou"] >= PASS["iou"] and not out["corners_missing"] and not out["corners_extra"]
                       and out["corner_max_m"] <= PASS["corner_m"] and len(w) == len(truth)
                       and out["wall_max_error_pct"] <= PASS["wall_pct"])
    return out


if __name__ == "__main__":
    scene = json.loads((Path(sys.argv[1]) / "scene.json").read_text())
    proposal = json.loads(Path(sys.argv[2]).read_text())
    print(json.dumps(score(scene["outline"], scene["dims"]["height"], proposal["polygon"], proposal["height"])))
