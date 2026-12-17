"""The model import converter contract (v1.0) as the worker's Python adapters need it.

Shared by the Blender adapter (run by Blender's own Python) and the reconstruction adapter (run by
the image's Python 3), so both check their input, measure their GLB and write their result the
same way. It imports nothing but the standard library. blender-adapter.test.ts holds these helpers
to core: the manifest hash, the input checks, profiles.json and the GLB figures, which must equal
the application's admission check (inspectEmbeddedGlb).
"""

import hashlib
import json
import os
import struct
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
HERE = os.path.dirname(os.path.abspath(__file__))
PROFILES = os.path.join(HERE, 'profiles.json')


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


def verify_input(request, input_root, extensions, what):
    """
    Contract section 4, in its order; the first violation fails the attempt. Returns the primary
    file's path and every manifest path. A primary file without one of `extensions` (lower case,
    with the dot) is unsupported_format, named by `what`.
    """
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
    if not primaries[0]['path'].lower().endswith(tuple(extensions)):
        raise Failure('unsupported_format', f'the primary file is not {what}')
    return primaries[0]['path'], expected


def resolve_profile(selection, named=None):
    """The exact numbers the report echoes (core's resolveProfile; named ones from profiles.json)."""
    if named is None:
        with open(PROFILES, encoding='utf-8') as handle:
            named = json.load(handle)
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


# ---------------------------------------------------------------- the run


def run(route, tools, convert, hierarchy):
    """
    One attempt, as every adapter runs it: read the request named by the environment, call
    `convert(request, input_root, attempt_root, report, warn)` for the outputs, and write
    result.json last, atomically. An expected failure (`Failure`) is a failed result and a normal
    exit; anything else propagates, so the process exits non-zero and the attempt is recorded as
    converter_crashed with its logs.
    """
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
        'converter': {'route': route, 'tools': tools()},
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
        'hierarchy': hierarchy,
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
