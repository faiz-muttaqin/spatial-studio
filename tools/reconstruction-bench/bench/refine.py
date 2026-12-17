"""Offline pose refinement from given poses: ICP edges between nearby keyframes plus a pose graph (Open3D).

usage: refine.py SCENE OUT_SCENE [--conf C] [--voxel M]
Writes a copy of the scene whose `pose` is refined; `true_pose` and files are shared. Odometry edges
come from consecutive frames, loop edges from frames that see the same place. An edge is dropped when
ICP moves it implausibly far or overlaps too little, after the RTAB-Map gates noted in ALGORITHM_STUDY.md.
"""
import argparse
import json
import time
from pathlib import Path

import numpy as np
import open3d as o3d

from scene import Scene, backproject

reg = o3d.pipelines.registration


def main():
    a = argparse.ArgumentParser()
    a.add_argument("scene")
    a.add_argument("out", type=Path)
    a.add_argument("--conf", type=int, default=128)
    a.add_argument("--voxel", type=float, default=0.04)
    a.add_argument("--max-shift", type=float, default=0.3)
    o = a.parse_args()
    s = Scene(o.scene)
    t0 = time.time()
    clouds = []
    for f in s.frames:
        p = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(backproject(s.depth(f, min_conf=o.conf, max_depth=4.0), f["depth_k"])))
        p = p.voxel_down_sample(o.voxel)
        p.estimate_normals(o3d.geometry.KDTreeSearchParamHybrid(o.voxel * 3, 30))
        clouds.append(p)
    poses = [np.array(f["pose"]) for f in s.frames]
    graph = reg.PoseGraph()
    for p in poses:
        graph.nodes.append(reg.PoseGraphNode(p))
    loops = dropped = 0
    for i in range(len(poses)):
        for j in range(i + 1, len(poses)):
            rel = np.linalg.inv(poses[j]) @ poses[i]
            near = np.linalg.norm(rel[:3, 3]) < 1.5 and np.degrees(np.arccos(np.clip((np.trace(rel[:3, :3]) - 1) / 2, -1, 1))) < 40
            if not (j == i + 1 or near) or min(len(clouds[i].points), len(clouds[j].points)) < 200:
                continue
            r = None
            t = rel
            for d in (0.25, 0.12, 0.06):
                r = reg.registration_icp(clouds[i], clouds[j], d, t, reg.TransformationEstimationPointToPlane(reg.TukeyLoss(d)),
                                         reg.ICPConvergenceCriteria(max_iteration=30))
                t = r.transformation
            shift = np.linalg.norm(t[:3, 3] - rel[:3, 3])
            if r.fitness < 0.3 or shift > o.max_shift:
                dropped += 1
                if j != i + 1:
                    continue
                t = rel  # keep the chain with the given relative pose
                info = np.eye(6) * 50.0
            else:
                info = reg.get_information_matrix_from_point_clouds(clouds[i], clouds[j], 0.06, t)
            graph.edges.append(reg.PoseGraphEdge(i, j, t, info, uncertain=j != i + 1))
            loops += j != i + 1
    reg.global_optimization(graph, reg.GlobalOptimizationLevenbergMarquardt(), reg.GlobalOptimizationConvergenceCriteria(),
                            reg.GlobalOptimizationOption(max_correspondence_distance=0.06, edge_prune_threshold=0.25, reference_node=0))
    o.out.mkdir(parents=True, exist_ok=True)
    for sub in ("rgb", "depth", "conf", "gt"):
        link = o.out / sub
        if (s.dir / sub).exists() and not link.exists():
            link.symlink_to(s.dir.resolve() / sub)
    meta = dict(s.meta, name=o.out.name)
    for f, n in zip(meta["frames"], graph.nodes):
        f["given_pose"], f["pose"] = f["pose"], n.pose.tolist()
    (o.out / "scene.json").write_text(json.dumps(meta))
    (o.out / "poses.json").write_text(json.dumps({f["id"]: f["pose"] for f in meta["frames"]}))
    (o.out / "given.json").write_text(json.dumps({f["id"]: f["given_pose"] for f in meta["frames"]}))
    print(json.dumps(dict(refine_s=round(time.time() - t0, 2), loop_edges=loops, dropped_edges=dropped, kept_after_prune=len(graph.edges))))


main()
