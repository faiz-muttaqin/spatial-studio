"""Hole fillers do what their names say and never touch a pixel the sensor measured."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

import holefill
import provenance as prov
from scene import Scene

BENCH = Path(__file__).resolve().parents[1]


class Methods(unittest.TestCase):
    def setUp(self):
        v, u = np.mgrid[0:96, 0:128]
        self.plane = (0.2 + 0.002 * u + 0.0015 * v).astype(np.float32)  # inverse depth of a slanted plane
        self.valid = np.ones(self.plane.shape, bool)
        self.valid[30:50, 40:75] = False
        self.rgb = np.full((*self.plane.shape, 3), 128, np.uint8)

    def test_harmonic_restores_a_hole_in_a_plane(self):
        out = holefill.harmonic(np.where(self.valid, self.plane, 0), self.valid, self.rgb)
        self.assertLess(np.abs(out - self.plane)[~self.valid].max(), 0.004)

    def test_nearest_only_copies_readings(self):
        out = holefill.nearest(np.where(self.valid, self.plane, 0), self.valid, self.rgb)
        self.assertTrue(np.isin(out, self.plane[self.valid]).all())

    def test_guided_does_not_bleed_across_an_edge_in_the_photo(self):
        inv = np.full((60, 80), 1.0, np.float32)
        inv[:, 40:] = 0.25
        rgb = np.zeros((60, 80, 3), np.uint8)
        rgb[:, 40:] = 240
        valid = np.ones(inv.shape, bool)
        valid[20:40, 36:44] = False
        out = holefill.guided(np.where(valid, inv, 0), valid, rgb)
        self.assertLess(np.abs(out - inv)[~valid].max(), 0.02)


class Cli(unittest.TestCase):
    def test_output_is_inferred_and_empty_wherever_the_sensor_measured(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            subprocess.run([sys.executable, str(BENCH / "synthetic.py"), str(d / "room"), "--frames", "6"], check=True, capture_output=True)
            s = Scene(d / "room")
            for method in ("nearest", "harmonic", "guided"):
                r = subprocess.run([sys.executable, str(BENCH / "holefill.py"), str(d / "room"), str(d / method), "--method", method],
                                   check=True, capture_output=True, text=True)
                self.assertEqual(json.loads(r.stdout)["frames"], 6)
                self.assertEqual(prov.declared(d / method)[:2], (prov.INFERRED, "sensor"))
                for f in s.frames:
                    fill, measured = np.load(d / method / f"{f['id']}.npy"), s.depth(f, min_conf=128) > 0
                    self.assertFalse((fill[measured] != 0).any(), method)
                    self.assertTrue((fill[~measured] > 0).any(), method)

    def test_max_hole_leaves_far_pixels_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            subprocess.run([sys.executable, str(BENCH / "synthetic.py"), str(d / "room"), "--frames", "4"], check=True, capture_output=True)
            s = Scene(d / "room")
            f = s.frames[0]
            import cv2

            z = cv2.imread(str(s.dir / f["depth"]), cv2.IMREAD_UNCHANGED)
            z[20:70, 40:120] = 0
            cv2.imwrite(str(s.dir / f["depth"]), z)
            for name, extra in (("all", []), ("gated", ["--max-hole", "5"])):
                subprocess.run([sys.executable, str(BENCH / "holefill.py"), str(d / "room"), str(d / name), "--method", "nearest", *extra], check=True, capture_output=True)
            self.assertGreater(np.load(d / "all" / "0.npy")[45, 80], 0)
            self.assertEqual(np.load(d / "gated" / "0.npy")[45, 80], 0)


if __name__ == "__main__":
    unittest.main()
