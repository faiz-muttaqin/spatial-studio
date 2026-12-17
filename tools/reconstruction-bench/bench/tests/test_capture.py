"""The manifest V2 reader: round trip against the harness's own exporter, and every way a bundle can be wrong."""
import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

import capture
from scene import FLIP, Scene

BENCH = Path(__file__).resolve().parents[1]


def run(script, *args):
    r = subprocess.run([sys.executable, str(BENCH / script), *map(str, args)], capture_output=True, text=True)
    if r.returncode:
        raise AssertionError(f"{script} failed:\n{r.stdout}\n{r.stderr}")
    return r


class Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.root = Path(cls.tmp.name)
        run("synthetic.py", cls.root / "room", "--frames", 12)
        run("to_bundle.py", cls.root / "room", cls.root / "bundle")

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def setUp(self):
        self.work = Path(tempfile.mkdtemp(dir=self.root))
        self.bundle = self.work / "bundle"
        shutil.copytree(self.root / "bundle", self.bundle)

    def manifest(self):
        return json.loads((self.bundle / "manifest.json").read_text())

    def save_manifest(self, m):
        (self.bundle / "manifest.json").write_text(json.dumps(m))

    def stream(self, m, kind):
        return next(s for s in m["streams"] if s["kind"] == kind)

    def put(self, data):
        sha = hashlib.sha256(data).hexdigest()
        (self.bundle / "artifacts" / sha).write_bytes(data)
        return sha

    def edit_index(self, kind, change, key="frames"):
        m = self.manifest()
        s = self.stream(m, kind)
        payload = json.loads((self.bundle / "artifacts" / s["artifact"]["sha256"]).read_text())
        change(payload[key])
        data = json.dumps(payload).encode()
        sha = self.put(data)
        s["artifact"].update(sha256=sha, uri=f"/api/artifacts/{sha}", byteLength=len(data))
        self.save_manifest(m)

    def read(self, **kw):
        return capture.read_bundle(self.bundle, self.work / "scene", **kw)

    def scene(self):
        return Scene(self.work / "scene")


class RoundTrip(Base):
    def test_everything_is_accepted(self):
        r = self.read()
        self.assertEqual(r["keyframes"], {"listed": 12, "accepted": 12, "refused": {}})
        self.assertEqual(r["depth"], {"listed": 12, "accepted": 12, "by_provenance": {"measured": 12}, "refused": {}})

    def test_poses_and_intrinsics_come_back(self):
        self.read()
        for want, got in zip(Scene(self.root / "room").frames, self.scene().frames):
            np.testing.assert_allclose(got["pose"], want["pose"], atol=1e-9)
            np.testing.assert_allclose(got["k"], want["k"])
            np.testing.assert_allclose(got["depth_k"], want["depth_k"])
            self.assertEqual(got["wh"], list(want["wh"]))

    def test_depth_and_confidence_are_bit_exact(self):
        self.read()
        a, b = Scene(self.root / "room"), self.scene()
        for want, got in zip(a.frames, b.frames):
            np.testing.assert_array_equal(b.depth(got), a.depth(want))
            np.testing.assert_array_equal(b.conf(got), a.conf(want))

    def test_fusing_the_read_scene_gives_the_same_surface(self):
        import open3d as o3d

        self.read()
        run("fuse.py", self.root / "room", self.work / "a.ply")
        run("fuse.py", self.work / "scene", self.work / "b.ply")
        a, b = (o3d.io.read_triangle_mesh(str(self.work / f"{x}.ply")) for x in "ab")
        self.assertEqual(len(a.triangles), len(b.triangles))
        np.testing.assert_allclose(a.get_surface_area(), b.get_surface_area(), rtol=1e-4)


class Provenance(Base):
    def test_smoothed_depth_is_inferred(self):
        def change(frames):
            for f in frames[:5]:
                f["kind"] = "smoothed"
        self.edit_index("depth-keyframes", change)
        self.assertEqual(self.read()["depth"]["by_provenance"], {"inferred": 5, "measured": 7})

    def test_depth_without_a_kind_is_unknown(self):
        def change(frames):
            for f in frames:
                del f["kind"]
        self.edit_index("depth-keyframes", change)
        self.assertEqual(self.read()["depth"]["by_provenance"], {"unknown": 12})

    def test_an_unheard_of_kind_is_unknown(self):
        self.edit_index("depth-keyframes", lambda fs: fs[0].update(kind="super-resolved"))
        self.assertEqual(self.read()["depth"]["by_provenance"], {"measured": 11, "unknown": 1})


class RefusedKeyframes(Base):
    def refused(self, change, reason):
        self.edit_index("rgb-keyframes", change)
        r = self.read()
        self.assertEqual(r["keyframes"]["refused"], {reason: 1})
        self.assertEqual(r["keyframes"]["accepted"], 11)
        self.assertEqual(r["depth"]["refused"], {"no_usable_rgb_keyframe": 1})

    def test_no_pose(self):
        self.refused(lambda fs: fs[2].update(pose=None), "no_pose")

    def test_no_intrinsics(self):
        self.refused(lambda fs: fs[2].update(intrinsics=None), "no_intrinsics")

    def test_negative_focal_length(self):
        self.refused(lambda fs: fs[2]["intrinsics"].update(fx=-1), "bad_intrinsics")

    def test_paused(self):
        self.refused(lambda fs: fs[2].update(trackingState="paused"), "tracking_paused")

    def test_scaled_pose(self):
        def change(fs):
            fs[2]["pose"] = [x * 2 if i < 12 else x for i, x in enumerate(fs[2]["pose"])]
        self.refused(change, "pose_not_rigid")

    def test_mirrored_pose(self):
        def change(fs):
            fs[2]["pose"][:3] = [-x for x in fs[2]["pose"][:3]]
        self.refused(change, "pose_not_rigid")

    def test_short_pose(self):
        self.refused(lambda fs: fs[2].update(pose=fs[2]["pose"][:12]), "pose_not_rigid")

    def test_wrong_declared_size(self):
        self.refused(lambda fs: fs[2].update(width=fs[2]["width"] - 1), "image_size_mismatch")

    def test_image_that_is_not_an_image(self):
        sha = self.put(b"not a jpeg")
        self.refused(lambda fs: fs[2].update(image={"uri": f"/api/artifacts/{sha}", "sha256": sha}), "image_undecodable")

    def test_missing_artifact(self):
        sha = "ab" * 32
        self.refused(lambda fs: fs[2].update(image={"uri": f"/api/artifacts/{sha}", "sha256": sha}), "artifact_missing")

    def test_uri_pointing_elsewhere(self):
        self.refused(lambda fs: fs[2]["image"].update(uri="https://example.com/x.jpg"), "bad_pointer")

    def test_path_in_place_of_a_hash(self):
        self.refused(lambda fs: fs[2].update(image={"uri": "/api/artifacts/../../etc/passwd", "sha256": "../../etc/passwd"}), "bad_pointer")

    def test_bytes_that_do_not_match_their_hash(self):
        m = self.manifest()
        s = self.stream(m, "rgb-keyframes")
        index = json.loads((self.bundle / "artifacts" / s["artifact"]["sha256"]).read_text())
        path = self.bundle / "artifacts" / index["frames"][2]["image"]["sha256"]
        path.write_bytes(path.read_bytes() + b"x")
        r = self.read()
        self.assertEqual(r["keyframes"]["refused"], {"hash_mismatch": 1})


class RefusedDepth(Base):
    def test_truncated_depth_keeps_the_photo(self):
        sha = self.put(b"\0" * 100)
        self.edit_index("depth-keyframes", lambda fs: fs[3].update(depth={"uri": f"/api/artifacts/{sha}", "sha256": sha}))
        r = self.read()
        self.assertEqual(r["keyframes"]["accepted"], 12)
        self.assertEqual((r["depth"]["accepted"], r["depth"]["refused"]), (11, {"depth_size_mismatch": 1}))
        self.assertNotIn("depth", self.scene().frames[3])

    def test_bad_confidence_keeps_the_depth(self):
        sha = self.put(b"\1" * 7)
        self.edit_index("depth-keyframes", lambda fs: fs[3].update(confidence={"uri": f"/api/artifacts/{sha}", "sha256": sha}))
        r = self.read()
        self.assertEqual(r["depth"]["accepted"], 12)
        self.assertEqual(r["depth"]["refused"], {"confidence_dropped:confidence_size_mismatch": 1})
        self.assertNotIn("conf", self.scene().frames[3])

    def test_no_confidence_is_fine(self):
        self.edit_index("depth-keyframes", lambda fs: fs[3].update(confidence=None))
        self.assertEqual(self.read()["depth"]["refused"], {})

    def test_second_depth_for_one_keyframe(self):
        self.edit_index("depth-keyframes", lambda fs: fs[3].update(rgbKeyframeId=fs[2]["rgbKeyframeId"]))
        self.assertEqual(self.read()["depth"]["refused"], {"second_depth_for_one_keyframe": 1})


class Segments(Base):
    def setUp(self):
        super().setUp()
        m = self.manifest()
        times = [f["t"] for f in Scene(self.root / "room").frames]
        samples = [dict(segment=0 if i < 9 else 1, timestamp=round(t * 1e9), transform=np.eye(4).flatten().tolist()) for i, t in enumerate(times)]
        m["streams"].append(dict(id="device-motion", kind="device-motion", inline=dict(coordinateSystem="arcore-world", samples=samples)))
        self.save_manifest(m)

    def test_the_largest_segment_is_kept(self):
        r = self.read()
        self.assertEqual(r["segments"], {"0": 9, "1": 3})
        self.assertEqual(r["keyframes"]["refused"], {"other_tracking_segment": 3})

    def test_a_segment_can_be_chosen(self):
        self.assertEqual(self.read(segment="1")["keyframes"]["accepted"], 3)

    def test_combining_segments_is_explicit_and_warned(self):
        r = self.read(segment="all")
        self.assertEqual(r["keyframes"]["accepted"], 12)
        self.assertTrue(any("combined on request" in w for w in r["warnings"]))


class CoordinateFrames(Base):
    def frames(self, decl):
        m = self.manifest()
        m["coordinateFrames"] = decl
        self.save_manifest(m)

    def test_a_parent_chain_is_applied_child_first(self):
        turn = np.array([[0, 0, 1, 0], [0, 1, 0, 0], [-1, 0, 0, 0], [0, 0, 0, 1.0]])
        shift = np.eye(4)
        shift[:3, 3] = [1, 2, 3]
        self.frames([{"id": "world", "convention": "arcore-world", "parentId": "site", "transform": turn.flatten("F").tolist()},
                     {"id": "site", "convention": "arcore-world", "transform": shift.flatten("F").tolist()}])
        self.read()
        want = Scene(self.root / "room").frames[0]
        gl = np.array(want["pose"]) @ FLIP
        np.testing.assert_allclose(self.scene().frames[0]["pose"], shift @ turn @ gl @ FLIP, atol=1e-9)

    def test_a_cycle_is_read_as_capture_world_and_warned(self):
        self.frames([{"id": "world", "convention": "arcore-world", "parentId": "world"}])
        r = self.read()
        self.assertTrue(any("cyclic" in w for w in r["warnings"]))

    def test_a_scaling_frame_is_refused(self):
        self.frames([{"id": "world", "convention": "arcore-world", "transform": np.diag([2, 2, 2, 1.0]).flatten().tolist()}])
        with self.assertRaises(capture.BundleError):
            self.read()


class UnreadableBundles(Base):
    def test_version_1(self):
        m = self.manifest()
        m["schemaVersion"] = 1
        self.save_manifest(m)
        with self.assertRaisesRegex(capture.BundleError, "schemaVersion 2"):
            self.read()

    def test_manifest_that_is_not_json(self):
        (self.bundle / "manifest.json").write_text("{")
        with self.assertRaisesRegex(capture.BundleError, "not JSON"):
            self.read()

    def test_duplicate_keyframe_ids(self):
        self.edit_index("rgb-keyframes", lambda fs: fs[1].update(id=fs[0]["id"]))
        with self.assertRaisesRegex(capture.BundleError, "duplicate ids"):
            self.read()

    def test_more_keyframes_than_the_contract_allows(self):
        self.edit_index("rgb-keyframes", lambda fs: fs.extend({**fs[0], "id": f"extra-{i}"} for i in range(300)))
        with self.assertRaisesRegex(capture.BundleError, "allows 300"):
            self.read()

    def test_tampered_index(self):
        m = self.manifest()
        path = self.bundle / "artifacts" / self.stream(m, "rgb-keyframes")["artifact"]["sha256"]
        path.write_bytes(path.read_bytes() + b" ")
        with self.assertRaisesRegex(capture.BundleError, "hash_mismatch"):
            self.read()

    def test_foreign_camera_convention(self):
        m = self.manifest()
        m["metadata"]["camera"]["convention"] = "opencv"
        self.save_manifest(m)
        with self.assertRaisesRegex(capture.BundleError, "camera convention"):
            self.read()

    def test_upload_plan_escaping_the_folder(self):
        (self.bundle / "artifacts.json").write_text(json.dumps({"artifacts": [{"path": "../outside.bin", "sha256": "ab" * 32}]}))
        with self.assertRaisesRegex(capture.BundleError, "outside the bundle"):
            self.read()

    def test_it_refuses_to_write_over_an_existing_scene(self):
        self.read()
        with self.assertRaisesRegex(capture.BundleError, "already holds a scene"):
            self.read()


class AndroidWriter(unittest.TestCase):
    """A session folder written by the Android companion's own ScanBundle.kt (see android-writer/make-fixture.sh)."""

    FIXTURE = BENCH / "tests" / "fixtures" / "android-session"

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.report = capture.read_bundle(cls.FIXTURE, Path(cls.tmp.name) / "scene")
        cls.scene = Scene(Path(cls.tmp.name) / "scene")
        cls.expected = json.loads(cls.FIXTURE.with_name("android-session.expected.json").read_text())

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_what_is_accepted_and_refused(self):
        self.assertEqual(self.report["keyframes"], {"listed": 6, "accepted": 4, "refused": {"tracking_paused": 1, "no_intrinsics": 1}})
        self.assertEqual(self.report["depth"], {"listed": 6, "accepted": 4, "by_provenance": {"measured": 3, "inferred": 1}, "refused": {"no_usable_rgb_keyframe": 2}})
        self.assertEqual(self.report["warnings"], [])

    def test_origin_of_each_depth_frame(self):
        self.assertEqual({f["capture_id"]: f["depth_provenance"] for f in self.scene.frames},
                         {e["capture_id"]: e["provenance"] for e in self.expected})

    def test_poses_and_intrinsics_survive_the_writers_rounding(self):
        for want, got in zip(self.expected, self.scene.frames):
            np.testing.assert_allclose(got["pose"], want["pose"], atol=5e-6)
            np.testing.assert_allclose(got["k"], want["k"], atol=1e-4)
            np.testing.assert_allclose(got["depth_k"], want["depth_k"], atol=1e-4)

    def test_depth_and_confidence_bytes(self):
        for want, got in zip(self.expected, self.scene.frames):
            mm = cv2.imread(str(self.scene.dir / got["depth"]), cv2.IMREAD_UNCHANGED)
            self.assertEqual(hashlib.sha256(mm.astype("<u2").tobytes()).hexdigest(), want["depth_sha256"])
            self.assertEqual(hashlib.sha256(self.scene.conf(got).tobytes()).hexdigest(), want["confidence_sha256"])

    def test_floor_and_ceiling_planes(self):
        self.assertEqual(self.scene.meta["capture"]["floor_y"], 0)
        self.assertAlmostEqual(self.scene.meta["capture"]["ceiling_y"], 2.6, places=3)

    def test_device_is_carried_over(self):
        self.assertEqual(self.scene.meta["capture"]["device"], {"manufacturer": "Synthetic", "model": "No device"})


if __name__ == "__main__":
    unittest.main()
