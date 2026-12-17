"""Export an open Blender file to GLB and compare it after re-import.

Run inside an isolated environment, with automatic script execution disabled:
  blender -b --factory-startup -Y --python-exit-code 1 input.blend \
    --python blender_compare.py -- output.glb report.json
The input is never saved. This script is not a sandbox.
"""
import collections
import hashlib
import json
import math
import os
import sys

import bpy


def arguments():
    args = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    if len(args) != 2:
        raise ValueError('Expected output.glb and report.json after --')
    output, report = map(os.path.abspath, args)
    source = os.path.abspath(bpy.data.filepath)
    if not source or not source.lower().endswith('.blend'):
        raise ValueError('Open a .blend file first')
    if not output.lower().endswith('.glb') or not report.lower().endswith('.json'):
        raise ValueError('Expected .glb output and .json report')
    if len({os.path.realpath(source), os.path.realpath(output), os.path.realpath(report)}) != 3:
        raise ValueError('Source, output and report must be different files')
    if os.path.lexists(output) or os.path.lexists(report):
        raise ValueError('Output and report must be new files')
    return source, output, report


def inventory():
    scene = bpy.context.scene
    depsgraph = bpy.context.evaluated_depsgraph_get()
    objects = list(scene.objects)
    counts = collections.Counter(obj.type for obj in objects)
    modifiers = collections.Counter(mod.type for obj in objects for mod in obj.modifiers if mod.show_viewport)
    mesh_objects = [obj for obj in objects if obj.type in {'MESH', 'CURVE', 'SURFACE', 'FONT', 'META'} and not obj.hide_render]
    lower = [math.inf] * 3
    upper = [-math.inf] * 3
    vertices = triangles = 0
    for obj in mesh_objects:
        evaluated = obj.evaluated_get(depsgraph)
        mesh = evaluated.to_mesh()
        if not mesh:
            continue
        try:
            mesh.calc_loop_triangles()
            vertices += len(mesh.vertices)
            triangles += len(mesh.loop_triangles)
            for vert in mesh.vertices:
                point = evaluated.matrix_world @ vert.co
                for axis in range(3):
                    lower[axis] = min(lower[axis], point[axis])
                    upper[axis] = max(upper[axis], point[axis])
        finally:
            evaluated.to_mesh_clear()
    images = []
    for image in bpy.data.images:
        if image.source != 'FILE' or not image.filepath:
            continue
        packed = bool(image.packed_file)
        images.append({'name': image.name, 'packed': packed,
                       'available': packed or os.path.isfile(bpy.path.abspath(image.filepath, library=image.library))})
    return {
        'objects': dict(sorted(counts.items())),
        'object_names': sorted(obj.name for obj in objects),
        'parents': {obj.name: obj.parent.name if obj.parent else None for obj in sorted(objects, key=lambda obj: obj.name)},
        'collections': sorted(collection.name for collection in bpy.data.collections if collection.objects),
        'constraints': sum(len(obj.constraints) for obj in objects),
        'objects_with_custom_properties': sum(bool(list(obj.keys())) for obj in objects),
        'render_geometry_objects': len(mesh_objects),
        'evaluated_vertices': vertices,
        'evaluated_triangles': triangles,
        'bounds_scene_units': [upper[i] - lower[i] for i in range(3)] if mesh_objects and vertices else None,
        'materials': sorted({slot.material.name for obj in mesh_objects for slot in obj.material_slots if slot.material}),
        'images': images,
        'modifiers': dict(sorted(modifiers.items())),
        'animated_objects': sum(bool(obj.animation_data) for obj in objects),
        'shape_key_objects': sum(bool(getattr(obj.data, 'shape_keys', None)) for obj in mesh_objects),
        'unit_scale': scene.unit_settings.scale_length,
    }


def main():
    source, output, report = arguments()
    with open(source, 'rb') as original:
        source_hash = hashlib.file_digest(original, 'sha256').hexdigest()
    before = inventory()
    if before['render_geometry_objects'] == 0 or before['evaluated_triangles'] == 0:
        raise ValueError('No renderable mesh triangles in the source')
    bpy.ops.export_scene.gltf(filepath=output, export_format='GLB', export_apply=True)
    if not os.path.isfile(output) or os.path.getsize(output) == 0:
        raise ValueError('Exporter did not produce a GLB')
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=output)
    after = inventory()
    warnings = []
    if before['objects'] != after['objects']:
        warnings.append('Object types or counts changed; review hierarchy and converted objects.')
    if before['modifiers']:
        warnings.append('Modifiers were evaluated into the exported geometry; the source retains them.')
    if before['constraints']:
        warnings.append('Constraints are not verified in GLB; review the evaluated result.')
    if before['objects_with_custom_properties']:
        warnings.append('Custom properties are not verified in the GLB; review metadata separately.')
    if before['animated_objects'] or before['shape_key_objects']:
        warnings.append('Animations and shape keys need separate review when applying modifiers.')
    missing = [item['name'] for item in before['images'] if not item['available']]
    if missing:
        warnings.append('Missing external image files: ' + ', '.join(missing))
    if before['evaluated_triangles'] != after['evaluated_triangles']:
        warnings.append('The evaluated triangle count changed during export and re-import.')
    source_scale = before['unit_scale']
    expected = [value * source_scale for value in before['bounds_scene_units']]
    actual = after['bounds_scene_units']
    dimensions_match = actual is not None and all(abs(a-b) <= max(1e-5, abs(a)*1e-5) for a, b in zip(expected, actual))
    if not dimensions_match:
        warnings.append('The world-space bounding dimensions differ after unit conversion.')
    if len(before['materials']) != len(after['materials']):
        warnings.append('The number of materials changed; compare material assignments and appearance.')
    if len(before['images']) > len(after['images']):
        warnings.append('Fewer file images are present after re-import; inspect texture assignments.')
    result = {'version': 1, 'blender_version': bpy.app.version_string,
              'source': os.path.basename(source), 'source_sha256': source_hash, 'output_bytes': os.path.getsize(output),
              'dimensions_comparison_m': {'source': expected, 'reimport': actual, 'match': dimensions_match},
              'export': {'format': 'GLB', 'apply_modifiers': True},
              'source_inventory': before, 'reimport_inventory': after,
              'warnings': warnings,
              'limitations': ['This comparison does not prove visual or semantic equivalence.',
                              'Geometry, materials, animation and linked assets require visual review.',
                              'Images rendered by Blender are not a comparison with the Spatial Studio viewer.']}
    with open(report, 'w', encoding='utf8') as file:
        json.dump(result, file, indent=2, allow_nan=False)
        file.write('\n')
    print('IMPORT_REPORT ' + json.dumps({'report': report, 'warnings': len(warnings)}))


main()
