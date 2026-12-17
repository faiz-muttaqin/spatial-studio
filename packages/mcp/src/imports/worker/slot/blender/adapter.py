"""The Blender adapter of the model import converter contract (v1.0), run inside the import worker.

The worker's PID 1 starts it with a fixed argument vector from the image's route table:

  /opt/blender/blender -b --factory-startup -Y --offline-mode --threads 2 --python-exit-code 1
      --python /opt/import-worker/blender/adapter.py

and an allowlisted environment naming the request, the read-only input root and the attempt root.
Blender opens no file from the command line. This script first checks the request and the input as
the contract's section 4 orders, then opens the primary .blend with scripts disabled (-Y on the
command line and use_scripts=False), exports one GLB with modifiers evaluated and the unit scale
applied, measures it against the master budget, and writes result.json last, atomically.

An expected failure is a failed result and a normal exit. Anything else is an exception, which
Blender turns into exit 1 (--python-exit-code), recorded as converter_crashed with the logs.

The contract's helpers are in ../python/import_contract.py, shared with the reconstruction adapter;
they import nothing from Blender, so blender-adapter.test.ts runs them with any Python 3. This
script is not a sandbox: the worker container is.
"""

import hashlib
import json
import os
import struct
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'python'))
from import_contract import (  # noqa: E402
    CONTRACT_VERSION,
    Failure,
    exceeded,
    measure_glb,
    reportable,
    resolve_profile,
    run,
    verify_input,
)

SOURCE_UNITS_IN_METRES = {'mm': 0.001, 'cm': 0.01, 'm': 1.0, 'in': 0.0254, 'ft': 0.3048}


def glb_node_names(data):
    """The node names of a GLB already measured (so its container is known to be well formed)."""
    json_length = struct.unpack('<I', data[12:16])[0]
    model = json.loads(data[20:20 + json_length].decode('utf-8'))
    return {node.get('name') for node in model.get('nodes', [])}


# ---------------------------------------------------------------- Blender

# Object types and what becomes of them in the GLB (contract section 7.1, per converter).
OBJECT_ACCOUNTING = {
    'MESH': 'in-output',
    'CURVE': 'in-output',
    'SURFACE': 'in-output',
    'FONT': 'in-output',
    'META': 'in-output',
    'ARMATURE': 'in-output',
    'EMPTY': 'expected-non-visual',
    'LATTICE': 'expected-non-visual',
    'CAMERA': 'reported-dropped',
    'LIGHT': 'reported-dropped',
    'LIGHT_PROBE': 'reported-dropped',
    'SPEAKER': 'reported-dropped',
    'CURVES': 'reported-dropped',
    'POINTCLOUD': 'reported-dropped',
    'VOLUME': 'reported-dropped',
    'GREASEPENCIL': 'reported-dropped',
    'GPENCIL': 'reported-dropped',
}


def dependency_state(bpy, raw, library, input_root, manifest_paths):
    """A direct reference, resolved as Blender resolves it, against the manifest only."""
    resolved = os.path.normpath(bpy.path.abspath(raw, library=library))
    if not resolved.startswith(input_root.rstrip('/') + '/'):
        return 'outside-manifest'
    relative = os.path.relpath(resolved, input_root).replace(os.sep, '/')
    return 'present' if relative in manifest_paths and os.path.isfile(resolved) else 'missing'


def convert(request, input_root, attempt_root, report, warn):
    """Opens, inspects, normalises and exports. Fills `report`; returns the outputs."""
    import bpy

    primary, manifest_paths = verify_input(request, input_root, ('.blend',), 'a .blend')
    profile = resolve_profile(request['profile'])
    report['resolvedProfile'] = profile
    limits = profile['master']['budget']
    report['budgets']['limits'] = limits
    options = request.get('options') or {}

    source = os.path.join(input_root, primary)
    try:
        bpy.ops.wm.open_mainfile(filepath=source, load_ui=False, use_scripts=False)
    except RuntimeError as error:
        raise Failure('unsupported_format', f'Blender could not open the file: {error}') from None
    # Code the file would run with auto-run on: text blocks registered to run on load, and drivers
    # whose expression needs Python (simple expressions are evaluated without it).
    registered = sum(1 for text in bpy.data.texts if text.use_module)
    python_drivers = 0
    for collection in (bpy.data.objects, bpy.data.meshes, bpy.data.materials, bpy.data.shape_keys,
                       bpy.data.node_groups, bpy.data.scenes, bpy.data.armatures, bpy.data.curves,
                       bpy.data.lights, bpy.data.cameras, bpy.data.worlds):
        for block in collection:
            animation = getattr(block, 'animation_data', None)
            for curve in animation.drivers if animation else []:
                if curve.driver.type == 'SCRIPTED' and not curve.driver.is_simple_expression:
                    python_drivers += 1
    if registered or python_drivers or bpy.app.autoexec_fail:
        warn(
            'scripts-not-run',
            f'Not run: {registered} text blocks registered to run on load and {python_drivers} drivers '
            'that need Python. Geometry that depends on them may differ from the author\'s view.',
            'review',
        )

    scene = bpy.context.scene
    units = scene.unit_settings
    override = options.get('sourceUnits')
    # scale_length is a 32-bit float: 0.01 is stored as 0.0099999998. Seven significant digits is
    # what it holds.
    metres_per_unit = SOURCE_UNITS_IN_METRES[override] if override else float(f'{units.scale_length:.7g}')
    report['units'] = {
        'source': {
            'system': units.system.lower(),
            'metresPerUnit': metres_per_unit,
            'evidence': 'override' if override else 'file-header',
        },
        'normalizedTo': 'metres-y-up',
        'normalizations': [{'kind': 'axis', 'value': 'z-up to y-up (the glTF exporter)'}],
    }

    objects = list(scene.objects)
    counts = {}
    for obj in objects:
        counts[obj.type] = counts.get(obj.type, 0) + 1
    report['coverage'] = [
        {'kind': f'object:{kind.lower()}', 'count': n, 'accounting': OBJECT_ACCOUNTING.get(kind, 'unaccounted')}
        for kind, n in sorted(counts.items())
    ]
    dropped = [f'{n} {k.lower()}' for k, n in sorted(counts.items()) if OBJECT_ACCOUNTING.get(k) == 'reported-dropped']
    if dropped:
        warn('objects-dropped', 'Not exported: ' + ', '.join(dropped) + '.', 'review')

    hidden = [obj.name for obj in objects if obj.hide_get() or obj.hide_viewport or obj.hide_render]
    exclude_hidden = options.get('hiddenObjects') == 'exclude'
    if any(obj.modifiers for obj in objects):
        warn('modifiers-evaluated', 'Modifiers were applied to the exported geometry; the source keeps them.', 'info')
    if any(getattr(obj.data, 'shape_keys', None) and obj.modifiers for obj in objects):
        warn('morph-targets-dropped', 'Shape keys are dropped where modifiers are applied.', 'review')
    if any(m.type == 'NODES' for obj in objects for m in obj.modifiers):
        warn('geometry-node-instances', 'Geometry Nodes instances are exported as meshes.', 'info')
    if any(obj.constraints for obj in objects):
        warn('constraints-not-verified', 'Constraints are not carried into the GLB as constraints.', 'info')

    dependencies = []
    for library in bpy.data.libraries:
        dependencies.append({
            'kind': 'blender-library',
            'reference': library.filepath[:1024],
            'state': dependency_state(bpy, library.filepath, None, input_root, manifest_paths),
        })
    for image in bpy.data.images:
        if image.packed_file or not image.filepath or image.source not in ('FILE', 'SEQUENCE', 'MOVIE', 'TILED'):
            continue
        dependencies.append({
            'kind': 'blender-image',
            'reference': image.filepath[:1024],
            'state': dependency_state(bpy, image.filepath, image.library, input_root, manifest_paths),
        })
    report['dependencies'] = dependencies
    unresolved = [d for d in dependencies if d['state'] != 'present']
    if unresolved:
        warn('dependencies-unresolved', f'{len(unresolved)} referenced files are missing or outside the upload.', 'review')

    if abs(metres_per_unit - 1.0) > 1e-12:
        # The exporter does not apply scale_length: a root empty scaled by it does, rigs included.
        root = bpy.data.objects.new('import-unit-scale', None)
        scene.collection.objects.link(root)
        root.scale = (metres_per_unit,) * 3
        unscaled = 0
        for obj in objects:
            if obj.parent is None:
                if obj.library is None:
                    obj.parent = root
                else:
                    unscaled += 1
        report['units']['normalizations'].append(
            {'kind': 'unit-scale', 'value': f'{metres_per_unit} m per Blender unit (a root empty)'}
        )
        if unscaled:
            warn('unit-scale-partial', f'{unscaled} linked objects could not be rescaled.', 'review')

    output = os.path.join(attempt_root, 'output', 'model.glb')
    bpy.ops.export_scene.gltf(
        filepath=output,
        export_format='GLB',
        use_active_scene=True,
        use_visible=exclude_hidden,
        export_apply=True,
        export_yup=True,
        export_cameras=False,
        export_lights=False,
        export_extras=False,
        export_gn_mesh=True,
        export_draco_mesh_compression_enable=False,
        export_image_format='AUTO',
    )
    if not os.path.isfile(output) or os.path.getsize(output) == 0:
        raise Failure('converter_output_invalid', 'the exporter wrote no GLB')
    with open(output, 'rb') as handle:
        data = handle.read()
    measured = measure_glb(data)
    # What became of hidden objects is read from the GLB, not assumed of the exporter.
    exported = glb_node_names(data)
    included = [name for name in hidden if name in exported]
    left_out = [name for name in hidden if name not in exported]
    if included:
        warn('hidden-objects-included', f'{len(included)} hidden objects are included.', 'review')
    if left_out:
        severity = 'info' if exclude_hidden else 'review'
        warn('hidden-objects-not-exported', f'{len(left_out)} hidden objects are not in the GLB.', severity)
    over = exceeded(limits, measured)
    report['budgets']['measured'], zero = reportable(measured)
    report['budgets']['exceeded'] = over
    if zero:
        warn('budget-zero', 'Not in the file, reported as 1 because the schema needs positive figures: ' + ', '.join(zero) + '.', 'info')
    if over:
        os.remove(output)
        raise Failure('resource_budget_exceeded', '; '.join(over))
    digest = hashlib.sha256(data).hexdigest()
    report['outputSha256'] = {'model.glb': digest}
    return [{'role': 'master', 'path': 'model.glb', 'bytes': len(data), 'sha256': digest, 'mediaType': 'model/gltf-binary'}]


def tools():
    import bpy

    release = os.environ.get('IMPORT_BLENDER_RELEASE_SHA256', 'unknown')
    entries = [{'name': 'blender', 'version': bpy.app.version_string, 'sha256OrImageDigest': release}]
    try:
        import io_scene_gltf2

        version = '.'.join(str(v) for v in io_scene_gltf2.bl_info['version'])
        entries.append({'name': 'io_scene_gltf2', 'version': version, 'sha256OrImageDigest': release})
    except Exception:
        pass
    with open(os.path.abspath(__file__), 'rb') as handle:
        entries.append({'name': 'import-adapter', 'version': CONTRACT_VERSION, 'sha256OrImageDigest': hashlib.sha256(handle.read()).hexdigest()})
    return entries


def main():
    run('blender', tools, convert, 'source-structure')


if __name__ == '__main__':
    main()
