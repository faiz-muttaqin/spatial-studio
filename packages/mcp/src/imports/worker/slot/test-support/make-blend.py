"""Writes the synthetic .blend fixtures for slot-image.test.ts, with the worker image's own Blender.

  blender -b --factory-startup --python make-blend.py -- <kind> <out.blend>

  units-cm  a box 40 x 100 x 30 units in a centimetre scene (scale_length 0.01), so 0.4 x 1.0 x
            0.3 m, and a hidden 1-unit cube beside it (hidden with the eye and from renders)
  autorun   a cube, a text block registered to run when the file loads and a scripted driver; each
            writes a marker under the attempt's logs/ (which the application copies) if it ever
            runs. They try nothing else.

Created here, never committed: no binary fixture and no licence question.
"""

import sys

import bpy

kind, out = sys.argv[sys.argv.index('--') + 1:]
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene

MARKER = """import os, pathlib
pathlib.Path(os.environ.get('IMPORT_ATTEMPT_ROOT', '/nonexistent'), 'logs', '{name}').write_text('ran')
"""

if kind == 'units-cm':
    scene.unit_settings.system = 'METRIC'
    scene.unit_settings.scale_length = 0.01
    bpy.ops.mesh.primitive_cube_add(size=1)
    box = bpy.context.object
    box.name = 'box'
    box.scale = (40, 100, 30)
    bpy.ops.object.transform_apply(scale=True)
    # Hidden with the eye (the usual way) and from renders.
    bpy.ops.mesh.primitive_cube_add(size=1, location=(100, 0, 0))
    hidden = bpy.context.object
    hidden.name = 'hidden'
    hidden.hide_set(True)
    hidden.hide_render = True
elif kind == 'autorun':
    bpy.ops.mesh.primitive_cube_add(size=1)
    cube = bpy.context.object
    text = bpy.data.texts.new('autorun.py')
    text.write(MARKER.format(name='text-block-ran'))
    text.use_module = True
    driver = cube.driver_add('location', 0).driver
    driver.type = 'SCRIPTED'
    driver.expression = (
        "__import__('pathlib').Path(__import__('os').environ.get('IMPORT_ATTEMPT_ROOT', '/nonexistent'),"
        " 'logs', 'driver-ran').write_text('ran') and 0"
    )
else:
    raise SystemExit(f'unknown kind {kind}')

bpy.ops.wm.save_as_mainfile(filepath=out)
