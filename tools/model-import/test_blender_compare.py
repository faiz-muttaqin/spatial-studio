"""Run inside a container with Blender and Python, with this directory mounted at /tools."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

BLENDER = os.environ.get('BLENDER', 'blender')
RUNNER = Path(__file__).with_name('blender_compare.py')
FIXTURE = '''
import bpy, sys
kind = sys.argv[-2]
out = sys.argv[-1]
bpy.ops.object.select_all(action='SELECT')
bpy.ops.object.delete(use_global=False)
if kind != 'empty':
    bpy.ops.mesh.primitive_cube_add(size=1)
    obj = bpy.context.object
    obj.scale = (0.4, 0.3, 1)
    material = bpy.data.materials.new('FixtureMaterial')
    material.use_nodes = True
    obj.data.materials.append(material)
    if kind == 'centimeters':
        bpy.context.scene.unit_settings.scale_length = 0.01
    if kind == 'bevel':
        mod = obj.modifiers.new('Round edge', 'BEVEL')
        mod.width = 0.08
        mod.segments = 3
    if kind == 'missing-image':
        img = bpy.data.images.new('MissingTexture', 2, 2)
        img.filepath = '/missing/texture.png'
        img.source = 'FILE'
        node = material.node_tree.nodes.new('ShaderNodeTexImage')
        node.image = img
        material.node_tree.links.new(node.outputs['Color'], material.node_tree.nodes.get('Principled BSDF').inputs['Base Color'])
bpy.ops.wm.save_as_mainfile(filepath=out)
'''


def run(*args):
    return subprocess.run([BLENDER, '-b', '--factory-startup', '-Y', '--python-exit-code', '1',
                           *map(str, args)], capture_output=True, text=True, timeout=120)


class ImportComparisonTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.dir = Path(self.temp.name)
        self.fixture_script = self.dir / 'fixture.py'
        self.fixture_script.write_text(FIXTURE)

    def tearDown(self):
        self.temp.cleanup()

    def fixture(self, kind):
        path = self.dir / (kind + '.blend')
        result = run('--python', self.fixture_script, '--', kind, path)
        self.assertEqual(result.returncode, 0, result.stderr)
        return path

    def convert(self, source, output=None, report=None):
        output = output or self.dir / 'candidate.glb'
        report = report or self.dir / 'report.json'
        result = run(source, '--python', RUNNER, '--', output, report)
        return result, output, report

    def test_box_export_and_source_remain_unchanged(self):
        source = self.fixture('box')
        old_hash = hashlib.sha256(source.read_bytes()).digest()
        result, output, report = self.convert(source)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(hashlib.sha256(source.read_bytes()).digest(), old_hash)
        self.assertEqual(output.read_bytes()[:4], b'glTF')
        data = json.loads(report.read_text())
        self.assertEqual(data['source_sha256'], old_hash.hex())
        self.assertTrue(data['dimensions_comparison_m']['match'])
        self.assertEqual(data['source_inventory']['evaluated_triangles'], 12)
        self.assertEqual(data['reimport_inventory']['evaluated_triangles'], 12)
        self.assertEqual(data['warnings'], [])

    def test_unit_scale_is_recorded(self):
        source = self.fixture('centimeters')
        result, _, report = self.convert(source)
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads(report.read_text())
        self.assertAlmostEqual(data['source_inventory']['unit_scale'], 0.01)
        self.assertFalse(data['dimensions_comparison_m']['match'])
        self.assertAlmostEqual(data['dimensions_comparison_m']['source'][0], 0.004)
        self.assertAlmostEqual(data['dimensions_comparison_m']['reimport'][0], 0.4)
        self.assertTrue(any('bounding dimensions differ' in warning for warning in data['warnings']), data['warnings'])

    def test_bevel_is_evaluated_and_disclosed(self):
        source = self.fixture('bevel')
        result, _, report = self.convert(source)
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads(report.read_text())
        self.assertGreater(data['source_inventory']['evaluated_triangles'], 12)
        self.assertEqual(data['source_inventory']['evaluated_triangles'], data['reimport_inventory']['evaluated_triangles'])
        self.assertTrue(any('Modifiers were evaluated' in warning for warning in data['warnings']))

    def test_missing_image_is_disclosed(self):
        source = self.fixture('missing-image')
        result, _, report = self.convert(source)
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads(report.read_text())
        self.assertTrue(any('Missing external image' in warning for warning in data['warnings']))

    def test_invalid_source_does_not_create_output(self):
        source = self.dir / 'invalid.blend'
        source.write_bytes(b'not a blender file')
        result, output, report = self.convert(source)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(output.exists())
        self.assertFalse(report.exists())

    def test_existing_output_is_not_overwritten(self):
        source = self.fixture('box')
        output = self.dir / 'existing.glb'
        output.write_bytes(b'existing-data')
        result, _, report = self.convert(source, output=output)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(output.read_bytes(), b'existing-data')
        self.assertFalse(report.exists())

    def test_empty_scene_and_source_as_report_are_refused(self):
        source = self.fixture('empty')
        result, output, report = self.convert(source)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(output.exists())
        self.assertFalse(report.exists())
        original = source.read_bytes()
        result, _, _ = self.convert(source, report=source)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(source.read_bytes(), original)


if __name__ == '__main__':
    unittest.main(verbosity=2)
