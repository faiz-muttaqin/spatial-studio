"""Object reconstruction on Google Scanned Objects (CC BY 4.0), rendered as RGB-D orbits of the object on a table.

usage: objects.py OUT.jsonl [NAME ...]      (zips are read from /lab/datasets/objects)

For each object: 48 views with a close-range depth error model, then three reconstructions through the same
fuse.py: the room setting (2 cm voxels), 3 mm voxels, and 3 mm voxels closed with Poisson, where everything
Poisson adds is inferred. The table is removed by plane detection, not by using the known geometry. Scores are
against the scanned mesh; recall is over the part of it that at least one camera could see.
"""
import json
import subprocess
import sys
import tempfile
import time
import zipfile
from pathlib import Path

import cv2
import numpy as np
import open3d as o3d
from scipy.spatial import cKDTree

import provenance as prov
from scene import FLIP, scale_k, write_depth, write_scene

BENCH = Path(__file__).resolve().parent
DATA = Path("/lab/datasets/objects")
WH, DWH, K = (640, 480), (256, 192), [520.0, 520.0, 319.5, 239.5]
Z_TO_Y_UP = np.array([[1, 0, 0], [0, 0, 1], [0, -1, 0.0]])


def load(name, tmp):
    with zipfile.ZipFile(DATA / f"{name}.zip") as z:
        (tmp / "model.obj").write_bytes(z.read("meshes/model.obj"))
        texture = cv2.imdecode(np.frombuffer(z.read("materials/textures/texture.png"), np.uint8), cv2.IMREAD_COLOR)
    m = o3d.io.read_triangle_mesh(str(tmp / "model.obj"))
    v = np.asarray(m.vertices) @ Z_TO_Y_UP.T
    v -= [(v[:, 0].min() + v[:, 0].max()) / 2, v[:, 1].min(), (v[:, 2].min() + v[:, 2].max()) / 2]
    m.vertices = o3d.utility.Vector3dVector(v)
    return m, np.asarray(m.triangle_uvs).reshape(-1, 3, 2), texture


def look_at(eye, target):
    fwd = (target - eye) / np.linalg.norm(target - eye)
    right = np.cross(fwd, [0, 1, 0])
    right /= np.linalg.norm(right)
    gl = np.eye(4)
    gl[:3, :3] = np.stack([right, np.cross(right, fwd), -fwd], 1)
    gl[:3, 3] = eye
    return gl @ FLIP


def rays(pose, k, wh):
    u, v = np.meshgrid(np.arange(wh[0]), np.arange(wh[1]))
    d = np.stack([(u - k[2]) / k[0], (v - k[3]) / k[1], np.ones(u.shape)], -1) @ pose[:3, :3].T
    return np.concatenate([np.broadcast_to(pose[:3, 3], d.shape), d], -1).astype(np.float32)


def render(mesh, uvs, texture, out, seed):
    rng = np.random.default_rng(seed)
    table = o3d.geometry.TriangleMesh.create_box(0.9, 0.02, 0.9).translate([-0.45, -0.02, -0.45])
    scene = o3d.t.geometry.RaycastingScene()
    object_id = scene.add_triangles(o3d.t.geometry.TriangleMesh.from_legacy(mesh))
    scene.add_triangles(o3d.t.geometry.TriangleMesh.from_legacy(table))
    ext = mesh.get_axis_aligned_bounding_box().get_extent()
    centre = np.array([0, ext[1] / 2, 0])
    radius = max(0.30, 1.9 * float(np.linalg.norm(ext)))
    th, tw = texture.shape[:2]
    frames = []
    for i in range(48):
        az, el = 2 * np.pi * (i % 24) / 24, np.radians(22 if i < 24 else 55)
        pose = look_at(centre + radius * np.array([np.cos(el) * np.cos(az), np.sin(el), np.cos(el) * np.sin(az)]), centre)
        hit = scene.cast_rays(o3d.core.Tensor(rays(pose, K, WH)))
        t, gid, pid = hit["t_hit"].numpy(), hit["geometry_ids"].numpy(), hit["primitive_ids"].numpy()
        normal = hit["primitive_normals"].numpy()
        shade = 0.55 + 0.45 * np.abs(normal @ (np.array([0.4, 0.8, 0.45]) / 1.0))
        img = np.zeros((*t.shape, 3), np.float32)
        obj = gid == object_id
        b = hit["primitive_uvs"].numpy()[obj]
        uv = (uvs[pid[obj]] * np.stack([1 - b.sum(1), b[:, 0], b[:, 1]], 1)[..., None]).sum(1)
        x, y = np.clip((uv[:, 0] * tw).astype(int), 0, tw - 1), np.clip(((1 - uv[:, 1]) * th).astype(int), 0, th - 1)
        img[obj] = texture[y, x]
        flat = np.isfinite(t) & ~obj
        p = pose[:3, 3] + t[flat][:, None] * rays(pose, K, WH)[..., 3:][flat]
        img[flat] = (110 + 70 * ((np.floor(p[:, 0] / 0.04) + np.floor(p[:, 2] / 0.04)) % 2))[:, None]
        img = np.clip(img * shade[..., None], 0, 255).astype(np.uint8)
        (out / "rgb").mkdir(parents=True, exist_ok=True)
        cv2.imwrite(str(out / "rgb" / f"{i}.png"), img)
        dk = scale_k(K, WH, DWH)
        z = scene.cast_rays(o3d.core.Tensor(rays(pose, dk, DWH)))["t_hit"].numpy()
        z = np.where(np.isfinite(z) & (z < 2.5), z, 0)
        smooth = cv2.GaussianBlur(rng.normal(size=z.shape), (0, 0), 2) * 4
        noisy = z + (0.0015 + 0.004 * z) * (0.7 * smooth + 0.5 * rng.normal(size=z.shape))
        noisy[(z == 0) | (rng.random(z.shape) < 0.03)] = 0
        write_depth(out / "depth" / f"{i}.png", noisy)
        frames.append(dict(id=str(i), t=float(i), rgb=f"rgb/{i}.png", k=K, wh=list(WH), pose=pose.tolist(), depth=f"depth/{i}.png",
                           depth_k=dk, depth_wh=list(DWH), depth_provenance="measured"))
    write_scene(out, name=out.name, source="google-scanned-objects", up=[0, 1, 0], frames=frames)
    return frames


def visible(mesh, pts, frames):
    scene = o3d.t.geometry.RaycastingScene()
    scene.add_triangles(o3d.t.geometry.TriangleMesh.from_legacy(mesh))
    seen = np.zeros(len(pts), bool)
    for f in frames:
        eye = np.array(f["pose"])[:3, 3]
        d = pts - eye
        t = scene.cast_rays(o3d.core.Tensor(np.concatenate([np.broadcast_to(eye, d.shape), d], 1).astype(np.float32)))["t_hit"].numpy()
        seen |= np.abs(t - 1) * np.linalg.norm(d, axis=1) < 0.002
    return seen


def isolate(mesh, voxel):
    """Remove the supporting plane, found by RANSAC, and keep the largest thing standing on it."""
    cloud = o3d.geometry.PointCloud(mesh.vertices)
    o3d.utility.random.seed(0)
    plane, _ = cloud.segment_plane(max(0.003, voxel / 2), 3, 2000)
    plane = np.array(plane) * (1 if plane[1] > 0 else -1)
    above = np.asarray(mesh.vertices) @ plane[:3] + plane[3] > max(0.004, 0.75 * voxel)
    out = o3d.geometry.TriangleMesh(mesh)
    out.remove_triangles_by_mask(~above[np.asarray(mesh.triangles)].all(1))
    out.remove_unreferenced_vertices()
    if len(out.triangles):
        lab, count, _ = out.cluster_connected_triangles()
        out.remove_triangles_by_mask(np.asarray(lab) != int(np.argmax(count)))
        out.remove_unreferenced_vertices()
    return out, plane


def close_holes(mesh, plane, gap=0.006):
    """Surface Poisson reconstruction adds beyond `gap` of the measured surface. All of it is inferred."""
    mesh.compute_vertex_normals()
    cloud = o3d.geometry.PointCloud(mesh.vertices)
    cloud.normals = mesh.vertex_normals
    closed, _ = o3d.geometry.TriangleMesh.create_from_point_cloud_poisson(cloud, depth=7, n_threads=1)
    box = mesh.get_axis_aligned_bounding_box()
    closed = closed.crop(o3d.geometry.AxisAlignedBoundingBox(box.min_bound - 0.01, box.max_bound + 0.01))
    if not len(closed.triangles):
        return closed
    near = o3d.t.geometry.RaycastingScene()
    near.add_triangles(o3d.t.geometry.TriangleMesh.from_legacy(mesh))
    c = np.asarray(closed.vertices)[np.asarray(closed.triangles)].mean(1)
    drop = (near.compute_distance(o3d.core.Tensor(c.astype(np.float32))).numpy() < gap) | (c @ plane[:3] + plane[3] < -0.002)
    closed.remove_triangles_by_mask(drop)
    closed.remove_unreferenced_vertices()
    return closed


def sample(mesh, n):
    o3d.utility.random.seed(0)
    return np.asarray(mesh.sample_points_uniformly(n).points)


def score(recon, truth, truth_pts, seen):
    pts = sample(recon, 100000)
    acc = cKDTree(truth_pts).query(pts)[0]
    comp = cKDTree(pts).query(truth_pts[seen])[0]
    out = dict(accuracy_median_mm=1000 * np.median(acc), completeness_median_mm=1000 * np.median(comp),
               chamfer_mm=500 * (acc.mean() + comp.mean()),
               bbox_error_mm=1000 * np.abs(recon.get_axis_aligned_bounding_box().get_extent() - truth.get_axis_aligned_bounding_box().get_extent()).max())
    for mm in (2, 5):
        p, r = (acc < mm / 1000).mean(), (comp < mm / 1000).mean()
        out |= {f"precision_{mm}mm": p, f"recall_{mm}mm": r, f"f_{mm}mm": 2 * p * r / max(p + r, 1e-9)}
    return {k: round(float(v), 4) for k, v in out.items()}


def main(out_path, names):
    o3d.utility.set_verbosity_level(o3d.utility.VerbosityLevel.Error)
    for seed, name in enumerate(names):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            truth, uvs, texture = load(name, tmp)
            frames = render(truth, uvs, texture, tmp / "scene", seed)
            truth_pts = sample(truth, 100000)
            seen = visible(truth, truth_pts, frames)
            fine = None
            for config, voxel in (("room-2cm", 0.02), ("object-3mm", 0.003), ("object-3mm-closed", 0.003)):
                row = dict(object=name, config=config, frames=len(frames), surface_never_visible=round(float(1 - seen.mean()), 4))
                t0 = time.time()
                if config != "object-3mm-closed":
                    r = subprocess.run([sys.executable, str(BENCH / "fuse.py"), str(tmp / "scene"), str(tmp / "m.ply"), "--voxel", str(voxel), "--max-depth", "2.5"],
                                       capture_output=True, text=True)
                    if r.returncode:
                        row["error"] = (r.stdout + r.stderr)[-400:]
                        recon = None
                    else:
                        recon, plane = isolate(o3d.io.read_triangle_mesh(str(tmp / "m.ply")), voxel)
                        if voxel < 0.01:
                            fine = (recon, plane)
                elif fine is None or not len(fine[0].triangles):
                    row["error"] = "nothing to close: the 3 mm reconstruction is empty"
                    recon = None
                else:
                    added = close_holes(o3d.geometry.TriangleMesh(fine[0]), fine[1])
                    recon = o3d.geometry.TriangleMesh(fine[0]) + added
                    v, f = np.asarray(recon.vertices), np.asarray(recon.triangles)
                    labels = np.r_[np.full(len(fine[0].triangles), prov.MEASURED, np.uint8), np.full(len(added.triangles), prov.INFERRED, np.uint8)]
                    row["provenance"] = prov.summary(v, f, labels)
                    if len(added.triangles):
                        d = cKDTree(truth_pts).query(sample(added, 20000))[0]
                        row["inferred_precision_5mm"] = round(float((d < 0.005).mean()), 4)
                if recon is not None:
                    if len(recon.triangles):
                        row |= score(recon, truth, truth_pts, seen) | dict(triangles=len(recon.triangles))
                    else:
                        row["error"] = "nothing left after removing the table: the object did not survive this voxel size"
                row["wall_s"] = round(time.time() - t0, 1)
                with open(out_path, "a") as f_:
                    f_.write(json.dumps(row) + "\n")
                print(name, config, {k: row.get(k) for k in ("f_5mm", "chamfer_mm", "bbox_error_mm", "inferred_precision_5mm", "error") if row.get(k) is not None}, flush=True)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2:] or sorted(p.stem for p in DATA.glob("*.zip")))
