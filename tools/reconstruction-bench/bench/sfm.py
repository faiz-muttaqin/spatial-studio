"""COLMAP through pycolmap on the CPU.

usage: sfm.py SCENE OUT [--inputs rgb|rgb,k|rgb,k,pose] [--features N] [--size PX] [--global-mapper]
Writes poses.json, points.ply and prints registration statistics.
"""
import argparse
import json
import shutil
import time
from pathlib import Path

import cv2
import numpy as np
import open3d as o3d
import pycolmap

from scene import Scene

a = argparse.ArgumentParser()
a.add_argument("scene")
a.add_argument("out", type=Path)
a.add_argument("--inputs", default="rgb")
a.add_argument("--features", type=int, default=4096)
a.add_argument("--frames", type=int, default=0)
a.add_argument("--threads", type=int, default=3)
a.add_argument("--global-mapper", action="store_true")
o = a.parse_args()
s = Scene(o.scene).subset(o.frames)
shutil.rmtree(o.out, ignore_errors=True)
(o.out / "images").mkdir(parents=True)
for f in s.frames:
    cv2.imwrite(str(o.out / "images" / f"{int(f['id']):06d}.png"), cv2.cvtColor(s.rgb(f), cv2.COLOR_RGB2BGR))
name = {f"{int(f['id']):06d}.png": f for f in s.frames}
db, k = o.out / "db.db", s.frames[0]["k"]
t0 = time.time()
reader = pycolmap.ImageReaderOptions()
if "k" in o.inputs.split(","):
    reader.camera_params = ",".join(map(str, [k[0], k[1], k[2] + .5, k[3] + .5]))  # COLMAP centres pixels at +0.5
    model = "PINHOLE"
else:
    model = "SIMPLE_RADIAL"
reader.camera_model = model
ext = pycolmap.FeatureExtractionOptions()
ext.num_threads, ext.use_gpu, ext.sift.max_num_features = o.threads, False, o.features
pycolmap.extract_features(db, o.out / "images", camera_mode=pycolmap.CameraMode.SINGLE, reader_options=reader, extraction_options=ext)
t1 = time.time()
mat = pycolmap.FeatureMatchingOptions()
mat.num_threads, mat.use_gpu = o.threads, False
pycolmap.match_exhaustive(db, matching_options=mat)
t2 = time.time()
if "pose" in o.inputs:
    # Known poses: rebuild the images with the given cameras, then triangulate only.
    d = pycolmap.Database.open(db)
    rec = pycolmap.Reconstruction()
    for cam in d.read_all_cameras():
        rec.add_camera_with_trivial_rig(cam)
    for im in d.read_all_images():
        w2c = np.linalg.inv(np.array(name[im.name]["pose"]))
        rec.add_image_with_trivial_frame(im, pycolmap.Rigid3d(w2c[:3]))
    d.close()
    rec = pycolmap.triangulate_points(rec, db, o.out / "images", o.out)
    recs = {0: rec}
elif o.global_mapper:
    recs = pycolmap.global_mapping(db, o.out / "images", o.out)
else:
    opt = pycolmap.IncrementalPipelineOptions()
    opt.num_threads = o.threads
    if "k" in o.inputs.split(","):
        opt.ba_refine_focal_length = opt.ba_refine_extra_params = False
    recs = pycolmap.incremental_mapping(db, o.out / "images", o.out, opt)
t3 = time.time()
stats = dict(features_s=round(t1 - t0, 2), matching_s=round(t2 - t1, 2), mapping_s=round(t3 - t2, 2), models=len(recs), frames=len(s.frames))
if recs:
    r = max(recs.values(), key=lambda x: x.num_reg_images())
    poses = {}
    for im in r.images.values():
        if im.has_pose:
            w2c = np.eye(4)
            w2c[:3] = im.cam_from_world().matrix()
            poses[name[im.name]["id"]] = np.linalg.inv(w2c).tolist()
    (o.out / "poses.json").write_text(json.dumps(poses))
    pts = np.array([p.xyz for p in r.points3D.values()])
    pc = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(pts))
    o3d.io.write_point_cloud(str(o.out / "points.ply"), pc)
    stats |= dict(registered=len(poses), points=len(pts), reproj_px=round(r.compute_mean_reprojection_error(), 3))
print(json.dumps(stats))
