"""Atlas resolution: subjects to bake, and a score for a baked GLB against photos that were left out of the bake.

usage: texture_study.py prepare DIR         DIR/room and DIR/object, each with scene/ and mesh.ply
       texture_study.py score GLB SCENE K   PSNR and SSIM against every K-th photo (to_glb.py --holdout K)

The room is a real home whose photos are 640x480. The object is a scanned sneaker rendered at 1600x1200, so that
there is detail in the source for a large atlas to keep. Scores count only pixels the GLB covers.
"""
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import cv2
import numpy as np
import open3d as o3d

import glb
import objects
import provenance as prov
from scene import Scene

BENCH = Path(__file__).resolve().parent


def fuse(scene, out, *args):
    subprocess.run([sys.executable, str(BENCH / "fuse.py"), str(scene), str(out), *args], check=True, capture_output=True)


def prepare(root):
    shutil.rmtree(root, ignore_errors=True)
    room = root / "room"
    room.mkdir(parents=True)
    (room / "scene").symlink_to("/lab/scenes/e2e/ipad-48018367-120")
    fuse(room / "scene", room / "mesh.ply", "--depth-scale", "1.0174")
    obj = root / "object"
    obj.mkdir()
    objects.WH, objects.K = (1600, 1200), [1300.0, 1300.0, 799.5, 599.5]
    with tempfile.TemporaryDirectory() as tmp:
        mesh, uvs, texture = objects.load("Reebok_ULTIMATIC_2V", Path(tmp))
        objects.render(mesh, uvs, texture, obj / "scene", 3)
        fuse(obj / "scene", Path(tmp) / "all.ply", "--voxel", "0.003", "--max-depth", "2.5")
        only, _ = objects.isolate(o3d.io.read_triangle_mesh(f"{tmp}/all.ply"), 0.003)
    o3d.io.write_triangle_mesh(str(obj / "mesh.ply"), only)
    np.save(prov.faces_path(obj / "mesh.ply"), np.full(len(only.triangles), prov.MEASURED, np.uint8))
    print(json.dumps({name: len(o3d.io.read_triangle_mesh(str(root / name / "mesh.ply")).triangles) for name in ("room", "object")}))


def ssim_map(a, b):
    a, b = (cv2.cvtColor(x, cv2.COLOR_RGB2GRAY).astype(np.float32) for x in (a, b))
    blur = lambda x: cv2.GaussianBlur(x, (11, 11), 1.5)  # noqa: E731
    ma, mb = blur(a), blur(b)
    va, vb, vab = blur(a * a) - ma * ma, blur(b * b) - mb * mb, blur(a * b) - ma * mb
    c1, c2 = (0.01 * 255) ** 2, (0.03 * 255) ** 2
    return ((2 * ma * mb + c1) * (2 * vab + c2)) / ((ma * ma + mb * mb + c1) * (va + vb + c2))


def score(path, scene_dir, holdout):
    doc, binary = glb.read(path)
    extras = doc["scenes"][0]["extras"]
    s = Scene(scene_dir)
    up = np.eye(3) if s.meta["up"] == [0, 1, 0] else np.array([[1, 0, 0], [0, 0, 1], [0, -1, 0.0]])
    attrs = doc["meshes"][0]["primitives"][0]["attributes"]
    v = (glb.array(doc, binary, attrs["POSITION"]) + np.array(extras["scanOffsetM"])) @ up
    uv = glb.array(doc, binary, attrs["TEXCOORD_0"])
    f = np.concatenate([glb.array(doc, binary, m["primitives"][0]["indices"]).reshape(-1, 3) for m in doc["meshes"]])
    view = doc["bufferViews"][doc["images"][0]["bufferView"]]
    atlas = cv2.cvtColor(cv2.imdecode(np.frombuffer(binary, np.uint8, view["byteLength"], view["byteOffset"]), cv2.IMREAD_COLOR), cv2.COLOR_BGR2RGB).astype(np.float32)
    solid = o3d.t.geometry.RaycastingScene()
    solid.add_triangles(o3d.core.Tensor(v.astype(np.float32)), o3d.core.Tensor(f.astype(np.uint32)))
    psnr, ssim, views = [], [], 0
    for i, fr in enumerate(s.frames):
        if i % holdout != holdout - 1:
            continue
        pose, k, (w, h) = np.array(fr["pose"]), fr["k"], fr["wh"]
        px, py = np.meshgrid(np.arange(w), np.arange(h))
        dirs = np.stack([(px - k[2]) / k[0], (py - k[3]) / k[1], np.ones(px.shape)], -1) @ pose[:3, :3].T
        rays = np.concatenate([np.broadcast_to(pose[:3, 3], dirs.shape), dirs], -1).astype(np.float32)
        hit = solid.cast_rays(o3d.core.Tensor(rays))
        tri = hit["primitive_ids"].numpy()
        on = tri != 0xFFFFFFFF
        if on.sum() < 2000:
            continue
        b = hit["primitive_uvs"].numpy()[on]
        t = (uv[f[tri[on]]] * np.stack([1 - b.sum(1), b[:, 0], b[:, 1]], 1)[..., None]).sum(1)
        x = np.clip(t[:, 0] * atlas.shape[1] - 0.5, 0, atlas.shape[1] - 1.001)
        y = np.clip(t[:, 1] * atlas.shape[0] - 0.5, 0, atlas.shape[0] - 1.001)
        x0, y0 = x.astype(int), y.astype(int)
        fx, fy = (x - x0)[:, None], (y - y0)[:, None]
        sampled = (atlas[y0, x0] * (1 - fx) + atlas[y0, x0 + 1] * fx) * (1 - fy) + (atlas[y0 + 1, x0] * (1 - fx) + atlas[y0 + 1, x0 + 1] * fx) * fy
        photo = s.rgb(fr)
        render = photo.copy()
        render[on] = sampled.clip(0, 255).astype(np.uint8)
        inner = cv2.erode(on.astype(np.uint8), np.ones((11, 11), np.uint8)).astype(bool)
        if inner.sum() < 1000:
            continue
        mse = ((render[inner].astype(np.float64) - photo[inner]) ** 2).mean()
        psnr.append(10 * np.log10(255**2 / max(mse, 1e-9)))
        ssim.append(float(ssim_map(render, photo)[inner].mean()))
        views += 1
    return dict(views=views, psnr_db=round(float(np.mean(psnr)), 2), ssim=round(float(np.mean(ssim)), 4), texelsWithoutPhoto=extras["texture"]["texelsWithoutPhoto"])


if __name__ == "__main__":
    if sys.argv[1] == "prepare":
        prepare(Path(sys.argv[2]))
    else:
        print(json.dumps(score(sys.argv[2], sys.argv[3], int(sys.argv[4]))))
