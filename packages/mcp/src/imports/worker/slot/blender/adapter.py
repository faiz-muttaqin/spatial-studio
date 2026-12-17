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

The helpers above `convert` import nothing from Blender, so test_adapter.py runs them with any
Python 3. This script is not a sandbox: the worker container is.
"""

import hashlib
import json
import os
import struct
import sys
import time

MIB = 1024 * 1024
CONTRACT_VERSION = '1.0'
MAX_MANIFEST_ENTRIES = 4096
MAX_REQUEST_BYTES = 4 * MIB
# Contract section 5.1, checked on the manifest before any parsing.
SOURCE_LIMITS = {'maxBytesPerFile': 64 * MIB, 'maxBytesPerBundle': 128 * MIB, 'maxFiles': 64}
BUDGET_KEYS = (
    'maxBytes',
    'maxTriangles',
    'maxNodes',
    'maxPrimitives',
    'maxMaterials',
    'maxImageSidePx',
    'maxTotalImagePixels',
    'maxDecodedTextureBytes',
    'maxDecodedAccessorBytes',
    'maxAnimationChannels',
    'maxLoaderArrayBytes',
)
SOURCE_UNITS_IN_METRES = {'mm': 0.001, 'cm': 0.01, 'm': 1.0, 'in': 0.0254, 'ft': 0.3048}
HERE = os.path.dirname(os.path.abspath(__file__))


class Failure(Exception):
    """An expected failure, carrying its contract failure code (section 8)."""

    def __init__(self, code, detail):
        super().__init__(detail)
        self.code = code
        self.detail = detail[:4000]


# ---------------------------------------------------------------- the request and the input


def canonical_json(value):
    """RFC 8785 for what a manifest holds: strings, integers, lists and objects (as core does)."""
    if value is None or isinstance(value, bool):
        return json.dumps(value)
    if isinstance(value, int):
        return str(value)
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        return '[' + ','.join(canonical_json(v) for v in value) + ']'
    if isinstance(value, dict):
        # Keys sort by UTF-16 code units; the manifest's keys are ASCII, where that is code points.
        return '{' + ','.join(
            json.dumps(k, ensure_ascii=False) + ':' + canonical_json(value[k]) for k in sorted(value)
        ) + '}'
    raise TypeError(f'canonical_json: unsupported {type(value).__name__}')


def manifest_sha256(manifest):
    form = canonical_json({'manifestVersion': manifest['manifestVersion'], 'entries': manifest['entries']})
    return hashlib.sha256(form.encode('utf-8')).hexdigest()


def file_sha256(path):
    digest = hashlib.sha256()
    size = 0
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(MIB), b''):
            digest.update(chunk)
            size += len(chunk)
    return size, digest.hexdigest()


def input_files(root):
    """Every regular file under root, relative; a link or another kind of file is a mismatch."""
    found = set()
    for directory, subdirectories, names in os.walk(root, followlinks=False):
        for name in subdirectories + names:
            path = os.path.join(directory, name)
            if os.path.islink(path):
                raise Failure('manifest_mismatch', f'the input holds a link: {os.path.relpath(path, root)}')
        for name in names:
            path = os.path.join(directory, name)
            if not os.path.isfile(path):
                raise Failure('manifest_mismatch', f'the input holds a non-regular file: {os.path.relpath(path, root)}')
            found.add(os.path.relpath(path, root).replace(os.sep, '/'))
    return found


def verify_input(request, input_root):
    """Contract section 4, in its order; the first violation fails the attempt."""
    if str(request.get('contractVersion', '')).split('.')[0] != CONTRACT_VERSION.split('.')[0]:
        raise Failure('contract_version_unsupported', f"contract {request.get('contractVersion')!r} is not 1.x")
    manifest = request['manifest']
    entries = manifest['entries']
    if len(entries) > MAX_MANIFEST_ENTRIES:
        raise Failure('manifest_mismatch', f'the manifest has {len(entries)} entries')
    if manifest_sha256(manifest) != manifest['manifestSha256']:
        raise Failure('manifest_mismatch', 'the manifest hash does not match its entries')
    expected = {e['path'] for e in entries}
    present = input_files(input_root)
    if present != expected:
        extra = sorted(present - expected)[:5]
        missing = sorted(expected - present)[:5]
        raise Failure('manifest_mismatch', f'the input differs from the manifest: extra {extra}, missing {missing}')
    for entry in entries:
        size, digest = file_sha256(os.path.join(input_root, entry['path']))
        if size != entry['bytes'] or digest != entry['sha256']:
            raise Failure('manifest_mismatch', f"{entry['path']} does not match its manifest entry")
    over = []
    if len(entries) > SOURCE_LIMITS['maxFiles']:
        over.append(f"files: {len(entries)} > {SOURCE_LIMITS['maxFiles']}")
    total = sum(e['bytes'] for e in entries)
    if total > SOURCE_LIMITS['maxBytesPerBundle']:
        over.append(f"bundleBytes: {total} > {SOURCE_LIMITS['maxBytesPerBundle']}")
    over += [
        f"fileBytes: {e['bytes']} > {SOURCE_LIMITS['maxBytesPerFile']}"
        for e in entries
        if e['bytes'] > SOURCE_LIMITS['maxBytesPerFile']
    ]
    if over:
        raise Failure('source_budget_exceeded', '; '.join(over))
    primaries = [e for e in entries if e['role'] == 'primary']
    if len(primaries) != 1:
        raise Failure('manifest_mismatch', 'the manifest has no single primary entry')
    if not primaries[0]['path'].lower().endswith('.blend'):
        raise Failure('unsupported_format', 'the primary file is not a .blend')
    return primaries[0]['path'], expected


def resolve_profile(selection, named):
    """The exact numbers the report echoes (core's resolveProfile; named ones from profiles.json)."""
    if isinstance(selection, str):
        if selection not in named:
            raise Failure('request_invalid', f'profile {selection!r} is not known')
        return named[selection]
    profile = {
        'id': 'custom',
        'master': {'budget': selection['master'], 'tessellation': selection['tessellation']},
        'compression': selection['compression'],
        'reduction': selection['reduction'],
    }
    if selection.get('delivery'):
        profile['delivery'] = {**selection['delivery'], 'tessellation': selection['tessellation']}
    return profile


# ---------------------------------------------------------------- the output

COMPONENT_BYTES = {5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4}
TYPE_COMPONENTS = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4, 'MAT2': 4, 'MAT3': 9, 'MAT4': 16}
# What three's loader allocates per skin joint (core's SKIN_JOINT_LOADER_BYTES).
SKIN_JOINT_LOADER_BYTES = 16 * 8 + 16 * 4


def image_size(mime, data):
    """Width and height from a PNG, JPEG or WebP header only, or None (core's glb-image-header)."""
    if mime == 'image/png' and len(data) >= 24 and data[:8] == b'\x89PNG\r\n\x1a\n' and data[12:16] == b'IHDR':
        return struct.unpack('>II', data[16:24])
    if mime == 'image/jpeg' and data[:2] == b'\xff\xd8':
        i = 2
        while i + 9 < len(data):
            if data[i] != 0xFF:
                return None
            marker = data[i + 1]
            if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
                i += 2
                continue
            length = struct.unpack('>H', data[i + 2:i + 4])[0]
            if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
                height, width = struct.unpack('>HH', data[i + 5:i + 9])
                return (width, height) if width and height else None
            i += 2 + length
        return None
    if mime == 'image/webp' and len(data) >= 30 and data[:4] == b'RIFF' and data[8:12] == b'WEBP':
        kind = data[12:16]
        if kind == b'VP8X':
            return (int.from_bytes(data[24:27], 'little') + 1, int.from_bytes(data[27:30], 'little') + 1)
        if kind == b'VP8 ' and data[23:26] == b'\x9d\x01\x2a':
            return (struct.unpack('<H', data[26:28])[0] & 0x3FFF, struct.unpack('<H', data[28:30])[0] & 0x3FFF)
        if kind == b'VP8L' and data[20] == 0x2F:
            bits = int.from_bytes(data[21:25], 'little')
            return ((bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1)
    return None


def measure_glb(data):
    """
    The figures of contract section 5.2 for a GLB, computed as the application's admission check
    computes them (core's inspectEmbeddedGlb): triangles and primitives per instance, scenes counted
    as nodes, distinct accessors at their stored width, the loader's copies, and decoded texture
    bytes with a third for mipmaps. The application checks the file again before any preview.
    """
    if len(data) < 28:
        raise Failure('converter_output_invalid', 'the GLB is smaller than its header')
    magic, version, length, json_length, json_type = struct.unpack('<IIIII', data[:20])
    json_end = 20 + json_length
    if magic != 0x46546C67 or version != 2 or length != len(data) or json_type != 0x4E4F534A or json_end + 8 > len(data):
        raise Failure('converter_output_invalid', 'the GLB header or chunk layout is not valid')
    bin_length, bin_type = struct.unpack('<II', data[json_end:json_end + 8])
    if bin_type != 0x004E4942 or json_end + 8 + bin_length != len(data):
        raise Failure('converter_output_invalid', 'the GLB does not end with one BIN chunk')
    try:
        model = json.loads(data[20:json_end].decode('utf-8'))
    except ValueError:
        raise Failure('converter_output_invalid', 'the GLB JSON chunk does not parse') from None
    binary = data[json_end + 8:]
    accessors = model.get('accessors', [])
    views = model.get('bufferViews', [])
    meshes = model.get('meshes', [])
    nodes = model.get('nodes', [])

    used = set()
    mesh_triangles = []
    for mesh in meshes:
        triangles = 0
        for p in mesh.get('primitives', []):
            used.update(p.get('attributes', {}).values())
            if 'indices' in p:
                used.add(p['indices'])
            for target in p.get('targets', []):
                used.update(target.values())
            source = p.get('indices', p.get('attributes', {}).get('POSITION'))
            vertices = accessors[source]['count'] if source is not None and source < len(accessors) else 0
            mode = p.get('mode', 4)
            if mode == 4:
                triangles += vertices // 3
            elif mode in (5, 6):
                triangles += max(vertices - 2, 0)
        mesh_triangles.append(triangles)
    for skin in model.get('skins', []):
        if 'inverseBindMatrices' in skin:
            used.add(skin['inverseBindMatrices'])
    channels = 0
    for animation in model.get('animations', []):
        for sampler in animation.get('samplers', []):
            used.update((sampler['input'], sampler['output']))
        for channel in animation.get('channels', []):
            target = channel.get('target', {})
            node = nodes[target['node']] if 'node' in target and target['node'] < len(nodes) else None
            if target.get('path') == 'weights' and node is not None:
                mesh = meshes[node['mesh']] if 'mesh' in node and node['mesh'] < len(meshes) else {}
                channels += 1 + len(mesh.get('primitives', [])) + len(node.get('children', []))
            else:
                channels += 1

    def element_bytes(a):
        return TYPE_COMPONENTS[a['type']] * COMPONENT_BYTES[a['componentType']]

    used = {i for i in used if isinstance(i, int) and 0 <= i < len(accessors)}
    accessor_bytes = sum(accessors[i]['count'] * element_bytes(accessors[i]) for i in used)

    def stride_of(a):
        view = views[a['bufferView']] if 'bufferView' in a and a['bufferView'] < len(views) else None
        stride = view.get('byteStride') if view else None
        return stride if stride is not None and stride != element_bytes(a) else None

    copies = bin_length
    loaded_views = {image['bufferView'] for image in model.get('images', []) if 'bufferView' in image}
    for i in used:
        a = accessors[i]
        if 'bufferView' in a:
            loaded_views.add(a['bufferView'])
        sparse = a.get('sparse')
        if sparse:
            loaded_views.update((sparse['indices']['bufferView'], sparse['values']['bufferView']))
            stride = stride_of(a)
            if stride is not None:
                copies += a['count'] * (stride - element_bytes(a))
    copies += sum(views[v]['byteLength'] for v in loaded_views if 0 <= v < len(views))
    for animation in model.get('animations', []):
        samplers = animation.get('samplers', [])
        for channel in animation.get('channels', []):
            sampler = samplers[channel['sampler']] if channel['sampler'] < len(samplers) else None
            output = accessors[sampler['output']] if sampler and sampler['output'] < len(accessors) else None
            if not output or not output.get('normalized'):
                continue
            stride = stride_of(output)
            elements = (
                output['count'] * TYPE_COMPONENTS[output['type']]
                if stride is None
                else output['count'] * stride // COMPONENT_BYTES[output['componentType']]
            )
            copies += elements * 4
    copies += sum(len(skin.get('joints', [])) * SKIN_JOINT_LOADER_BYTES for skin in model.get('skins', []))

    max_side = pixels = texture_bytes = 0
    for image in model.get('images', []):
        view = views[image['bufferView']] if 'bufferView' in image and image['bufferView'] < len(views) else None
        if not view:
            raise Failure('converter_output_invalid', 'an image is not embedded in the GLB')
        start = view.get('byteOffset', 0)
        size = image_size(image.get('mimeType'), binary[start:start + view['byteLength']])
        if not size:
            raise Failure('converter_output_invalid', f"an image has no readable {image.get('mimeType')} header")
        width, height = size
        max_side = max(max_side, width, height)
        pixels += width * height
        texture_bytes += -(-(width * height * 4 * 4) // 3)

    primitives = triangles = 0
    for node in nodes:
        if 'mesh' in node and node['mesh'] < len(meshes):
            primitives += len(meshes[node['mesh']].get('primitives', []))
            triangles += mesh_triangles[node['mesh']]
    return {
        'maxBytes': len(data),
        'maxTriangles': triangles,
        'maxNodes': len(nodes) + len(model.get('scenes', [])),
        'maxPrimitives': primitives,
        'maxMaterials': len(model.get('materials', [])),
        'maxImageSidePx': max_side,
        'maxTotalImagePixels': pixels,
        'maxDecodedTextureBytes': texture_bytes,
        'maxDecodedAccessorBytes': accessor_bytes,
        'maxAnimationChannels': channels,
        'maxLoaderArrayBytes': accessor_bytes + copies,
    }


def glb_node_names(data):
    """The node names of a GLB already measured (so its container is known to be well formed)."""
    json_length = struct.unpack('<I', data[12:16])[0]
    model = json.loads(data[20:20 + json_length].decode('utf-8'))
    return {node.get('name') for node in model.get('nodes', [])}


def exceeded(limits, measured):
    return [f'{k}: {measured[k]} > {limits[k]}' for k in BUDGET_KEYS if measured[k] > limits[k]]


def reportable(measured):
    """
    The contract's schema takes positive figures only, so a dimension the file does not have (no
    image, no animation) is written as 1, and the warnings name it.
    """
    zero = [k for k in BUDGET_KEYS if measured[k] < 1]
    return {k: max(1, measured[k]) for k in BUDGET_KEYS}, zero


def write_result(attempt_root, result):
    temporary = os.path.join(attempt_root, '.result.json.partial')
    with open(temporary, 'w', encoding='utf-8') as handle:
        json.dump(result, handle, allow_nan=False)
    os.replace(temporary, os.path.join(attempt_root, 'result.json'))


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

    primary, manifest_paths = verify_input(request, input_root)
    with open(os.path.join(HERE, 'profiles.json'), encoding='utf-8') as handle:
        profile = resolve_profile(request['profile'], json.load(handle))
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
    import resource

    started = time.time()
    clock = time.monotonic()
    request_file = os.environ['IMPORT_REQUEST_FILE']
    input_root = os.environ['IMPORT_INPUT_ROOT']
    attempt_root = os.environ['IMPORT_ATTEMPT_ROOT']
    if os.path.getsize(request_file) > MAX_REQUEST_BYTES:
        raise RuntimeError('request.json is too large')
    with open(request_file, encoding='utf-8') as handle:
        request = json.load(handle)

    warnings = []
    report = {
        'contractVersion': CONTRACT_VERSION,
        'jobId': request['jobId'],
        'attemptId': request['attemptId'],
        'converter': {'route': 'blender', 'tools': tools()},
        'applicationGitSha': request['applicationGitSha'],
        'sourceManifestSha256': request['manifest']['manifestSha256'],
        'outputSha256': {},
        'resolvedProfile': None,
        'appliedTessellation': {'linearDeflectionMm': None, 'angularDeflectionDeg': None},
        'units': {
            'source': {'system': 'unknown', 'metresPerUnit': None, 'evidence': 'assumed'},
            'normalizedTo': 'metres-y-up',
            'normalizations': [],
        },
        'hierarchy': 'source-structure',
        'coverage': [],
        'dependencies': [],
        'dependencyDiscovery': 'direct-references-only',
        'budgets': {'limits': None, 'measured': {k: 1 for k in BUDGET_KEYS}, 'exceeded': []},
        'reductions': [],
        'warnings': warnings,
        'fidelity': [],
        'repeatability': 'unverified',
        'safeToReview': False,
        'eligibleForPublication': False,
    }

    def warn(code, message, severity):
        warnings.append({'code': code, 'message': message, 'severity': severity})

    failure = None
    outputs = []
    try:
        outputs = convert(request, input_root, attempt_root, report, warn)
    except Failure as error:
        failure = error
    if report['budgets']['limits'] is None:
        # The request failed before a profile was resolved; the schema still needs a full budget.
        report['budgets']['limits'] = {k: 1 for k in BUDGET_KEYS}
        warn('budgets-not-measured', 'No budget was resolved or measured.', 'info')

    usage = resource.getrusage(resource.RUSAGE_SELF)
    children = resource.getrusage(resource.RUSAGE_CHILDREN)
    report['timing'] = {
        'startedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(started)),
        'finishedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'wallTimeMs': round((time.monotonic() - clock) * 1000),
    }
    report['resources'] = {
        'peakMemoryBytes': max(usage.ru_maxrss, children.ru_maxrss) * 1024,
        'cpuTimeMs': round((usage.ru_utime + usage.ru_stime + children.ru_utime + children.ru_stime) * 1000),
    }
    blocking = any(w['severity'] == 'block' for w in warnings)
    report['safeToReview'] = failure is None and not report['budgets']['exceeded'] and not blocking
    report['eligibleForPublication'] = (
        report['safeToReview']
        and not any(c['accounting'] == 'unaccounted' for c in report['coverage'])
        and all(d['state'] == 'present' for d in report['dependencies'])
    )
    if failure:
        result = {
            'contractVersion': CONTRACT_VERSION,
            'status': 'failed',
            'failure': {'code': failure.code, 'detail': failure.detail},
            'outputs': [],
            'report': report,
        }
    else:
        review = any(w['severity'] == 'review' for w in warnings) or not report['eligibleForPublication']
        result = {
            'contractVersion': CONTRACT_VERSION,
            'status': 'review_required' if review else 'succeeded',
            'outputs': outputs,
            'report': report,
        }
    write_result(attempt_root, result)
    print(json.dumps({'adapter': 'done', 'status': result['status'], 'failure': failure.code if failure else None}))


if __name__ == '__main__':
    main()
