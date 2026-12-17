"""Export the open .blend to GLB with one of the benchmarked policies.

    blender -b --factory-startup -Y --python-exit-code 1 <file.blend> --python blender_export.py -- <mode> <out.glb>

Modes
  default    exporter defaults (modifiers not evaluated)
  apply      export_apply=True
  unitfix    export_apply=True, with all root objects parented under an empty scaled by the
             scene's unit scale_length (in memory only; the source file is never saved)
  gn         export_apply=True, export_gn_mesh=True (Geometry Nodes instances)
"""

import sys

import bpy

mode, output = sys.argv[sys.argv.index("--") + 1 :]
options = {"filepath": output, "export_format": "GLB"}
if mode in ("apply", "unitfix", "gn"):
    options["export_apply"] = True
if mode == "gn":
    options["export_gn_mesh"] = True
if mode == "unitfix":
    scene = bpy.context.scene
    scale = scene.unit_settings.scale_length
    if abs(scale - 1.0) > 1e-9:
        root = bpy.data.objects.new("UnitScale", None)
        roots = [o for o in scene.objects if o.parent is None]
        scene.collection.objects.link(root)
        root.scale = (scale, scale, scale)
        for obj in roots:
            obj.parent = root
bpy.ops.export_scene.gltf(**options)
