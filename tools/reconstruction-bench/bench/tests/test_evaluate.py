"""The scores catch what they claim to catch."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
import open3d as o3d

import evaluate
import provenance as prov
import rooms
from scene import Scene

BENCH = Path(__file__).resolve().parents[1]
BOX = [(0, 0), (5.2, 0), (5.2, 3.8), (0, 3.8)]
L = [(0, 0), (6.0, 0), (6.0, 2.7), (3.6, 2.7), (3.6, 4.5), (0, 4.5)]


class RoomScores(unittest.TestCase):
    def test_exact_outline_passes(self):
        r = rooms.score(L, 2.6, L, 2.6)
        self.assertTrue(r["pass"])
        self.assertEqual(r["corner_max_m"], 0)

    def test_a_rectangle_with_the_floor_area_of_an_l_fails(self):
        side = 22.68 / 4.5
        r = rooms.score(L, 2.6, [(0, 0), (side, 0), (side, 4.5), (0, 4.5)], 2.6)
        self.assertLess(abs(r["area_error_pct"]), 0.1)
        self.assertFalse(r["pass"])
        self.assertEqual(r["corners"], 4)
        self.assertLess(r["iou"], 0.95)

    def test_start_corner_and_winding_do_not_matter(self):
        self.assertTrue(rooms.score(L, 2.6, L[3:] + L[:3], None)["pass"])
        self.assertTrue(rooms.score(L, 2.6, L[::-1], None)["pass"])

    def test_a_point_in_the_middle_of_a_wall_is_not_a_corner(self):
        r = rooms.score(BOX, 2.6, [(0, 0), (2.5, 0.01), (5.2, 0), (5.2, 3.8), (0, 3.8)], 2.6)
        self.assertEqual(r["corners"], 4)
        self.assertTrue(r["pass"])

    def test_one_displaced_corner_is_reported(self):
        r = rooms.score(BOX, 2.6, [(0, 0), (5.2, 0), (5.45, 3.8), (0, 3.8)], 2.6)
        self.assertAlmostEqual(r["corner_max_m"], 0.25, places=2)
        self.assertFalse(r["pass"])

    def test_a_short_wall_is_reported(self):
        r = rooms.score(BOX, 2.6, [(0, 0), (4.8, 0), (4.8, 3.8), (0, 3.8)], 2.6)
        self.assertAlmostEqual(r["wall_max_error_m"], 0.4, places=2)
        self.assertFalse(r["pass"])

    def test_no_proposal(self):
        r = rooms.score(BOX, 2.6, None, None)
        self.assertFalse(r["proposed"])
        self.assertFalse(r["pass"])
        self.assertIsNone(r["ceiling_error_m"])

    def test_ceiling_error_is_signed_and_independent(self):
        r = rooms.score(BOX, 2.6, BOX, 2.45)
        self.assertEqual(r["ceiling_error_m"], -0.15)
        self.assertTrue(r["pass"])


class SurfaceScores(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.dir = d = Path(cls.tmp.name)
        subprocess.run([sys.executable, str(BENCH / "synthetic.py"), str(d / "room"), "--frames", "40"], check=True, capture_output=True)
        subprocess.run([sys.executable, str(BENCH / "fuse.py"), str(d / "room"), str(d / "gt.ply"), "--depth", "gt"], check=True, capture_output=True)
        cls.scene = Scene(d / "room")
        cls.clean = o3d.io.read_triangle_mesh(str(d / "gt.ply"))

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def score(self, extra=None, labels=None, inp=None):
        m = o3d.geometry.TriangleMesh(self.clean)
        if extra is not None:
            m += extra
        path = str(self.dir / "scored.ply")
        o3d.io.write_triangle_mesh(path, m)
        prov.faces_path(path).unlink(missing_ok=True)
        if labels is not None:
            np.save(prov.faces_path(path), labels(len(self.clean.triangles), len(m.triangles)))
        return evaluate.mesh(self.scene, path, 60000, inp)

    def slab(self, size, at):
        return o3d.geometry.TriangleMesh.create_box(*size).translate(at)

    def test_clean_mesh_has_no_false_surface(self):
        r = self.score()
        self.assertLess(r["free_space_share"], 0.01)
        self.assertLess(r["outside_room_share"], 0.01)
        self.assertGreater(r["coverage_5cm"], 0.9)

    def test_a_panel_floating_in_the_room_is_free_space(self):
        r = self.score(self.slab((1.6, 1.6, 0.02), (1.8, 0.6, 3.05)))
        self.assertGreater(r["free_space_share"], 0.01)
        self.assertLess(r["outside_room_share"], 0.01)

    def test_a_panel_behind_the_wall_is_outside_the_room_and_invisible_to_precision(self):
        clean = self.score()
        r = self.score(self.slab((0.02, 2.4, 3.6), (6.4, 0.1, 0.1)))
        self.assertGreater(r["outside_room_share"], 0.08)
        self.assertGreater(r["precision_5cm"], clean["precision_5cm"] - 0.01)
        self.assertLess(r["free_space_share"], 0.01)

    def test_scores_are_split_by_provenance(self):
        r = self.score(self.slab((1.6, 1.6, 0.02), (1.8, 0.6, 3.05)),
                       labels=lambda n, total: np.r_[np.full(n, prov.MEASURED, np.uint8), np.full(total - n, prov.INFERRED, np.uint8)])
        self.assertLess(r["provenance"]["measured"]["freeSpaceShare"], 0.01)
        self.assertGreater(r["provenance"]["inferred"]["freeSpaceShare"], 0.3)

    def test_reference_surface_no_input_saw(self):
        inp = Scene(self.dir / "room").subset(3)
        few, all_ = self.score(inp=inp), self.score(inp=Scene(self.dir / "room"))
        self.assertGreater(few["reference_unseen_share"], all_["reference_unseen_share"] + 0.2)


class DepthScores(unittest.TestCase):
    def test_missing_frames_are_counted_not_skipped(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            subprocess.run([sys.executable, str(BENCH / "synthetic.py"), str(d / "room"), "--frames", "10"], check=True, capture_output=True)
            s = Scene(d / "room")
            (d / "pred").mkdir()
            for f in s.frames[3:]:
                np.save(d / "pred" / f"{f['id']}.npy", s.depth(f, "gt"))
            r = evaluate.depth(s, str(d / "pred"))
            self.assertEqual((r["frames_expected"], r["frames_missing"], r["frames"]), (10, 3, 7))
            self.assertLess(r["mae"], 0.002)
            self.assertLess(r["coverage_all_frames"], 0.75)


if __name__ == "__main__":
    unittest.main()
