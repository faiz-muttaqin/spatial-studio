"""Provenance survives fusion, simplification and export, and estimated depth cannot move measured geometry."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np
import open3d as o3d
import trimesh

import glb
import provenance as prov
from scene import Scene

BENCH = Path(__file__).resolve().parents[1]


def run(script, *args, ok=True):
    r = subprocess.run([sys.executable, str(BENCH / script), *map(str, args)], capture_output=True, text=True)
    if ok and r.returncode:
        raise AssertionError(f"{script} failed:\n{r.stdout}\n{r.stderr}")
    return r


def load(path):
    m = o3d.io.read_triangle_mesh(str(path))
    v, f = np.asarray(m.vertices), np.asarray(m.triangles)
    return v, f, prov.load_faces(path, len(f))


def triangle_set(v, f):
    t = np.round(v[f], 4)
    order = np.lexsort(t.transpose(2, 0, 1), axis=1)
    t = np.take_along_axis(t, order[:, :, None], 1).reshape(len(t), 9)
    return t[np.lexsort(t.T)]


class Provenance(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.dir = d = Path(cls.tmp.name)
        run("synthetic.py", d / "room", "--frames", 40)
        s = Scene(d / "room")
        # A sensor that never returns depth on the right third of any image, and an estimator that does.
        for f in s.frames:
            path = s.dir / f["depth"]
            z = cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
            z[:, z.shape[1] * 2 // 3 :] = 0
            cv2.imwrite(str(path), z)
        (d / "fill").mkdir()
        (d / "undeclared").mkdir()
        for f in s.frames:
            z = s.depth(f, "gt", max_depth=5.0)
            np.save(d / "fill" / f"{f['id']}.npy", z)
            np.save(d / "undeclared" / f"{f['id']}.npy", z)
        prov.declare(d / "fill", "inferred", "rgb", engine="test")
        run("fuse.py", d / "room", d / "measured.ply")
        run("fuse.py", d / "room", d / "filled.ply", "--fill", d / "fill")
        run("fuse.py", d / "room", d / "unknown.ply", "--depth", d / "undeclared")

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_sensor_fusion_is_all_measured(self):
        _, f, labels = load(self.dir / "measured.ply")
        self.assertGreater(len(f), 1000)
        self.assertTrue((labels == prov.MEASURED).all())

    def test_fill_adds_inferred_surface(self):
        _, _, labels = load(self.dir / "filled.ply")
        self.assertGreater((labels == prov.INFERRED).sum(), 500)
        self.assertFalse((labels == prov.UNKNOWN).any())

    def test_fill_does_not_move_measured_geometry(self):
        mv, mf, _ = load(self.dir / "measured.ply")
        fv, ff, labels = load(self.dir / "filled.ply")
        np.testing.assert_allclose(triangle_set(fv, ff[labels == prov.MEASURED]), triangle_set(mv, mf), atol=2e-4)

    def test_inferred_surface_keeps_clear_of_measured_surface(self):
        v, f, labels = load(self.dir / "filled.ply")
        measured = o3d.t.geometry.RaycastingScene()
        measured.add_triangles(o3d.core.Tensor(v.astype(np.float32)), o3d.core.Tensor(f[labels == prov.MEASURED].astype(np.uint32)))
        c = v[f[labels == prov.INFERRED]].mean(1).astype(np.float32)
        self.assertGreaterEqual(measured.compute_distance(o3d.core.Tensor(c)).numpy().min(), 0.04 - 1e-4)

    def test_the_initial_voxel_allocation_does_not_change_the_surface(self):
        run("fuse.py", self.dir / "room", self.dir / "grown.ply", "--blocks", 50)
        mv, mf, _ = load(self.dir / "measured.ply")
        gv, gf, _ = load(self.dir / "grown.ply")
        np.testing.assert_allclose(triangle_set(gv, gf), triangle_set(mv, mf), atol=2e-4)

    def test_depth_without_a_declaration_is_unknown(self):
        _, _, labels = load(self.dir / "unknown.ply")
        self.assertTrue((labels == prov.UNKNOWN).all())

    def test_a_derived_folder_cannot_call_itself_measured(self):
        liar = self.dir / "liar"
        liar.mkdir(exist_ok=True)
        (liar / "provenance.json").write_text(json.dumps({"provenance": "measured"}))
        r = run("fuse.py", self.dir / "room", self.dir / "liar.ply", "--depth", liar, ok=False)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("cannot declare itself measured", r.stderr)

    def test_frames_can_declare_their_own_class(self):
        meta = json.loads((self.dir / "room" / "scene.json").read_text())
        for f in meta["frames"][::2]:
            f["depth_provenance"] = "inferred"
        mixed = self.dir / "mixed"
        mixed.mkdir(exist_ok=True)
        for sub in ("rgb", "depth", "conf", "gt"):
            if not (mixed / sub).exists():
                (mixed / sub).symlink_to(self.dir / "room" / sub)
        (mixed / "scene.json").write_text(json.dumps(meta))
        run("fuse.py", mixed, self.dir / "mixed.ply")
        _, _, labels = load(self.dir / "mixed.ply")
        self.assertIn(prov.MEASURED, labels)
        self.assertIn(prov.INFERRED, labels)

    def test_unusable_frames_are_counted(self):
        meta = json.loads((self.dir / "room" / "scene.json").read_text())
        meta["frames"][0]["pose"] = None
        meta["frames"][1]["depth"] = "depth/absent.png"
        del meta["frames"][2]["depth"]
        broken = self.dir / "broken"
        broken.mkdir(exist_ok=True)
        for sub in ("rgb", "depth", "conf", "gt"):
            if not (broken / sub).exists():
                (broken / sub).symlink_to(self.dir / "room" / sub)
        (broken / "scene.json").write_text(json.dumps(meta))
        r = json.loads(run("fuse.py", broken, self.dir / "broken.ply").stdout)
        self.assertEqual(r["frames_expected"], 40)
        self.assertEqual(r["frames"], 37)
        self.assertEqual(r["skipped"], {"no_pose": 1, "depth_file_missing": 1, "no_depth": 1})

    def test_a_frame_too_sparse_to_touch_a_voxel_block_is_counted(self):
        # Open3D samples the depth image on a grid when it looks for blocks, and aborts when that finds none.
        sparse = self.dir / "sparse"
        sparse.mkdir(exist_ok=True)
        frames = Scene(self.dir / "room").frames
        for f in frames:
            z = np.load(self.dir / "fill" / f"{f['id']}.npy")
            if f is frames[0]:
                z = np.zeros_like(z)
                z[1, 1] = 2.0
            np.save(sparse / f"{f['id']}.npy", z)
        prov.declare(sparse, "inferred", "rgb", engine="test")
        r = json.loads(run("fuse.py", self.dir / "room", self.dir / "sparse.ply", "--depth", sparse).stdout)
        self.assertEqual(r["skipped"], {"too_little_depth": 1})
        self.assertEqual(r["frames"], 39)

    def test_a_fill_frame_with_almost_nothing_to_add_does_not_fail_the_job(self):
        crumbs = self.dir / "crumbs"
        crumbs.mkdir(exist_ok=True)
        for f in Scene(self.dir / "room").frames:
            z = np.zeros_like(np.load(self.dir / "fill" / f"{f['id']}.npy"))
            z[1, 1] = 0.3
            np.save(crumbs / f"{f['id']}.npy", z)
        prov.declare(crumbs, "inferred", "rgb", engine="test")
        r = json.loads(run("fuse.py", self.dir / "room", self.dir / "crumbs.ply", "--fill", crumbs).stdout)
        self.assertGreater(r["fill_skipped"]["too_little_depth"], 0)
        _, _, labels = load(self.dir / "crumbs.ply")
        self.assertTrue((labels == prov.MEASURED).all())

    def test_a_stale_sidecar_is_an_error(self):
        stale = self.dir / "stale.ply"
        stale.write_bytes((self.dir / "measured.ply").read_bytes())
        np.save(prov.faces_path(stale), np.full(3, prov.MEASURED, np.uint8))
        with self.assertRaises(ValueError):
            prov.load_faces(stale, 1000)

    def export(self, name, *args):
        out = self.dir / f"{name}.glb"
        run("to_glb.py", self.dir / "room", self.dir / f"{name}.ply", out, "--triangles", 6000, "--texture", 256, *args)
        return out, *glb.read(out)

    def test_glb_from_measured_depth_says_so(self):
        _, doc, _ = self.export("measured")
        extras = doc["scenes"][0]["extras"]
        self.assertEqual([n["name"] for n in doc["nodes"]], ["measured"])
        self.assertIs(extras["inferred"], False)

    def test_glb_with_fill_keeps_the_classes_apart_through_simplification(self):
        path, doc, binary = self.export("filled", "--simplified", self.dir / "filled-small.ply")
        extras = doc["scenes"][0]["extras"]
        self.assertIs(extras["inferred"], True)
        self.assertEqual({n["name"] for n in doc["nodes"]}, {"measured", "inferred"})
        v, f, labels = load(self.dir / "filled.ply")
        src = o3d.t.geometry.RaycastingScene()
        src.add_triangles(o3d.core.Tensor(v.astype(np.float32)), o3d.core.Tensor(f[labels == prov.MEASURED].astype(np.uint32)))
        mesh = next(m for m in doc["meshes"] if m["name"] == "measured")
        prim = mesh["primitives"][0]
        pos = glb.array(doc, binary, prim["attributes"]["POSITION"]) + np.array(extras["scanOffsetM"], np.float32)
        idx = glb.array(doc, binary, prim["indices"]).reshape(-1, 3)
        dist = src.compute_distance(o3d.core.Tensor(np.ascontiguousarray(pos[idx].mean(1), np.float32))).numpy()
        self.assertLess(np.percentile(dist, 95), 0.05, "triangles exported as measured must lie on measured surface")
        self.assertEqual(sum(c["triangles"] for c in extras["provenance"].values()), sum(doc["accessors"][m["primitives"][0]["indices"]]["count"] // 3 for m in doc["meshes"]))

    def test_glb_from_undeclared_depth_claims_neither(self):
        _, doc, _ = self.export("unknown")
        extras = doc["scenes"][0]["extras"]
        self.assertEqual([n["name"] for n in doc["nodes"]], ["unknown"])
        self.assertIsNone(extras["inferred"])

    def test_glb_records_texels_no_photo_saw(self):
        _, doc, _ = self.export("measured")
        t = doc["scenes"][0]["extras"]["texture"]
        self.assertGreaterEqual(t["texelsWithoutPhoto"], 0)
        self.assertLess(t["texelsWithoutPhoto"], 0.6)

    def test_an_independent_reader_opens_the_glb(self):
        path, doc, _ = self.export("filled")
        scene = trimesh.load(path)
        self.assertEqual(sum(len(g.faces) for g in scene.geometry.values()),
                         sum(c["triangles"] for c in doc["scenes"][0]["extras"]["provenance"].values()))

    def test_vertex_colour_mode(self):
        _, doc, _ = self.export("filled", "--mode", "vertex")
        self.assertIn("COLOR_0", doc["meshes"][0]["primitives"][0]["attributes"])


if __name__ == "__main__":
    unittest.main()
