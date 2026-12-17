"""The reconstruction adapter of the model import converter contract (v1.0), run inside the import worker.

Route `open3d-tsdf`, for a capture bundle (`.scanbundle`, docs/spatial-studio/RECONSTRUCTION.md). The
worker's PID 1 starts it with a fixed argument vector from the image's route table:

  /usr/bin/python3 -I -B /opt/import-worker/reconstruction/adapter.py

and an allowlisted environment naming the request, the read-only input root and the attempt root.
It checks the request and the input as the contract's section 4 orders, then reads the bundle: every
entry stored, every artifact checked against the hash it is named by, the bundle's own manifest
against the capture manifest's hash. Each keyframe the bundle names is checked as the capture contract
defines it and refused with a reason when it cannot be used. fusion.py fuses the rest with the
phone's poses into one textured GLB in the capture's world frame (metres, Y up, not re-centred), which
is measured against the master budget; result.json is written last, atomically.

This file imports only the standard library, so reconstruction-adapter.test.ts runs its checks with
any Python 3. The numerical work is in fusion.py, which needs the image's packages.
"""

import hashlib
import json
import math
import os
import re
import sys
import zipfile
from collections import Counter

HERE = os.path.dirname(os.path.abspath(__file__))
# Started with -I, so neither this folder nor PYTHONPATH is on the path by itself.
sys.path[:0] = [HERE, os.path.join(HERE, '..', 'python')]
from import_contract import (  # noqa: E402
    CONTRACT_VERSION,
    MIB,
    Failure,
    exceeded,
    image_size,
    measure_glb,
    reportable,
    resolve_profile,
    run,
    verify_input,
)

ROUTE = 'open3d-tsdf'
BUNDLE_FORMAT = 'spatial-studio-capture-bundle'
BUNDLE_KEYS = {
    'format', 'version', 'captureManifestSha256', 'sessionId', 'keyframes', 'keyframesListed',
    'keyframesUsable', 'depthRangeFactor',
}
# The capture contract's bounds (packages/core/src/capture/streams.ts).
MAX_KEYFRAMES = 300
MAX_ARTIFACT_BYTES = 16 * MIB
MAX_LONG_EDGE = 1920
MAX_DEPTH_PIXELS = 1_000_000
# bundle.json, manifest.json, three indexes, and an image, depth and confidence per keyframe.
MAX_ENTRIES = 5 + 3 * MAX_KEYFRAMES
DEPTH_RANGE_FACTOR = (0.8, 1.2)
SHA256 = re.compile(r'[0-9a-f]{64}')
ARTIFACT = re.compile(r'artifacts/([0-9a-f]{64})')
URI_SHA256 = re.compile(r'([0-9a-f]{64})(?:[?#].*)?$')
TRACKING_STATES = {'tracking', 'paused', 'stopped', 'none'}
DEPTH_PROVENANCE = {'raw': 'measured', 'smoothed': 'inferred'}
# What a bundle that is fused as it should be leaves out on purpose: the triangles and the atlas.
TARGET_TRIANGLES = 20_000
TEXTURE_PX = 1024


def damaged(detail):
    return Failure('unsupported_format', f'the capture bundle is damaged: {detail}')


# ---------------------------------------------------------------- the bundle


class Bundle:
    """A capture bundle: a stored zip of bundle.json, manifest.json and artifacts/<sha256>."""

    def __init__(self, path):
        try:
            self.archive = zipfile.ZipFile(path)
        except (zipfile.BadZipFile, OSError):
            raise Failure('unsupported_format', 'the primary file is not a capture bundle (not a zip archive)') from None
        infos = self.archive.infolist()
        if len(infos) > MAX_ENTRIES:
            raise damaged(f'{len(infos)} entries, more than a capture of {MAX_KEYFRAMES} keyframes needs')
        self.entries = {}
        for info in infos:
            name = info.filename
            if name in self.entries:
                raise damaged(f'{name!r} appears twice')
            if name not in ('bundle.json', 'manifest.json') and not ARTIFACT.fullmatch(name):
                raise damaged(f'unexpected entry {name[:80]!r}')
            if info.compress_type != zipfile.ZIP_STORED or info.compress_size != info.file_size or info.flag_bits & 0x1:
                raise damaged(f'{name} is compressed or encrypted; a bundle stores its entries')
            if info.file_size > MAX_ARTIFACT_BYTES:
                raise damaged(f'{name} is over 16 MB')
            self.entries[name] = info
        for name in ('bundle.json', 'manifest.json'):
            if name not in self.entries:
                raise Failure('unsupported_format', f'the primary file is not a capture bundle (no {name})')

    def read(self, name):
        try:
            return self.archive.read(self.entries[name])
        except (zipfile.BadZipFile, OSError):
            raise damaged(f'{name} cannot be read (its CRC does not match)') from None

    def artifact(self, sha256):
        """An artifact's bytes, checked against its name; None when the bundle does not carry it."""
        name = f'artifacts/{sha256}'
        if name not in self.entries:
            return None
        data = self.read(name)
        if hashlib.sha256(data).hexdigest() != sha256:
            raise damaged(f'{name} does not match its hash')
        return data


def read_bundle_manifest(bundle):
    try:
        meta = json.loads(bundle.read('bundle.json'))
    except ValueError:
        raise damaged('bundle.json is not JSON') from None
    if not isinstance(meta, dict) or meta.get('format') != BUNDLE_FORMAT:
        raise Failure('unsupported_format', 'the primary file is not a capture bundle (bundle.json names another format)')
    if meta.get('version') != 1:
        raise Failure('unsupported_format', f"capture bundle version {meta.get('version')!r} is not 1")
    extra = sorted(set(meta) - BUNDLE_KEYS)
    missing = sorted(BUNDLE_KEYS - set(meta))
    keyframes = meta.get('keyframes')
    factor = meta.get('depthRangeFactor')
    if extra or missing:
        raise damaged(f'bundle.json has unknown fields {extra[:5]} or lacks {missing[:5]}')
    if not isinstance(meta['captureManifestSha256'], str) or not SHA256.fullmatch(meta['captureManifestSha256']):
        raise damaged('bundle.json names no capture manifest hash')
    if not isinstance(meta['sessionId'], str) or not meta['sessionId']:
        raise damaged('bundle.json has no session id')
    if (
        not isinstance(keyframes, list)
        or not 1 <= len(keyframes) <= MAX_KEYFRAMES
        or not all(isinstance(k, str) and k for k in keyframes)
        or len(set(keyframes)) != len(keyframes)
    ):
        raise damaged(f'bundle.json must name 1 to {MAX_KEYFRAMES} distinct keyframes')
    for key in ('keyframesListed', 'keyframesUsable'):
        if not isinstance(meta[key], int) or isinstance(meta[key], bool) or meta[key] < 0:
            raise damaged(f'bundle.json {key} is not a count')
    if factor is not None and not (
        number(factor) and DEPTH_RANGE_FACTOR[0] <= factor <= DEPTH_RANGE_FACTOR[1]
    ):
        raise damaged(f'the depth range factor must be between {DEPTH_RANGE_FACTOR[0]} and {DEPTH_RANGE_FACTOR[1]}')
    return meta


# ---------------------------------------------------------------- the capture


class Refused(Exception):
    """One keyframe cannot be used; the message is the reason it is counted under."""


def number(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


def size(x):
    return isinstance(x, int) and not isinstance(x, bool) and x > 0


def intrinsics(value):
    if not isinstance(value, dict) or not all(number(value.get(k)) for k in ('fx', 'fy', 'cx', 'cy')):
        raise Refused('bad-intrinsics')
    k = [float(value[x]) for x in ('fx', 'fy', 'cx', 'cy')]
    if k[0] <= 0 or k[1] <= 0 or k[2] < 0 or k[3] < 0:
        raise Refused('bad-intrinsics')
    return k


def matrix(value):
    """A column-major list of 16 numbers as rows of a 4x4, or None."""
    if not isinstance(value, list) or len(value) != 16 or not all(number(x) for x in value):
        return None
    return [[float(value[c * 4 + r]) for c in range(4)] for r in range(4)]


def multiply(a, b):
    return [[sum(a[r][k] * b[k][c] for k in range(4)) for c in range(4)] for r in range(4)]


def rigid(m):
    """A rotation with no scale or mirror, and a plain last row."""
    if any(abs(m[3][c] - (1.0 if c == 3 else 0.0)) > 1e-4 for c in range(4)):
        return False
    for i in range(3):
        for j in range(3):
            dot = sum(m[i][k] * m[j][k] for k in range(3))
            if abs(dot - (1.0 if i == j else 0.0)) > 5e-3:
                return False
    det = (
        m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
        - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
        + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
    )
    return det > 0.98


IDENTITY = [[1.0 if r == c else 0.0 for c in range(4)] for r in range(4)]


def frame_transform(frames, frame_id, warnings, kind):
    """A stream's frame as a transform into the root frame, resolved as core's resolveFrameTransform does."""
    by_id = {f.get('id'): f for f in frames if isinstance(f, dict)}
    out, seen, current = IDENTITY, set(), frame_id
    while current:
        frame = by_id.get(current)
        if frame is None or current in seen:
            warnings.append(f'{kind}: its coordinate frame is undefined or cyclic, so it was read as capture world')
            return IDENTITY
        seen.add(current)
        if 'transform' in frame:
            m = matrix(frame['transform'])
            if m is None or not rigid(m):
                raise Failure('unsupported_format', f'coordinate frame {str(current)[:64]!r} has a transform that is not rigid')
            out = multiply(m, out)
        current = frame.get('parentId')
    return out


def sha_of(pointer):
    if not isinstance(pointer, dict):
        return None
    sha256 = pointer.get('sha256')
    if isinstance(sha256, str) and SHA256.fullmatch(sha256):
        return sha256
    uri = pointer.get('uri')
    found = URI_SHA256.search(uri) if isinstance(uri, str) else None
    return found.group(1) if found else None


def stream_payload(bundle, stream):
    """A stream's payload, inline or from the bundle; None when the bundle does not carry it."""
    if 'inline' in stream:
        return stream['inline']
    sha256 = sha_of(stream.get('artifact'))
    data = bundle.artifact(sha256) if sha256 else None
    if data is None:
        return None
    try:
        return json.loads(data)
    except ValueError:
        raise damaged(f"the {stream.get('kind')} payload is not JSON") from None


def frame_list(payload, kind):
    frames = payload.get('frames') if isinstance(payload, dict) else None
    if not isinstance(frames, list) or not all(isinstance(f, dict) for f in frames):
        raise damaged(f'the {kind} index has no frames list')
    if len(frames) > MAX_KEYFRAMES:
        raise damaged(f'the {kind} index lists {len(frames)} frames; the contract allows {MAX_KEYFRAMES}')
    return frames


def image_type(data):
    if data[:3] == b'\xff\xd8\xff':
        return 'jpg'
    if data[:8] == b'\x89PNG\r\n\x1a\n':
        return 'png'
    return None


def image_dimensions(kind, data):
    """Width and height from a JPEG's or PNG's header (the shared helper reads both)."""
    return image_size('image/jpeg' if kind == 'jpg' else 'image/png', data)


def tracking_segments(bundle, streams, warnings):
    """(timestamp, segment) pairs of the device trajectory, sorted by time."""
    stream = streams.get('device-motion')
    if stream is None:
        return []
    try:
        payload = stream_payload(bundle, stream)
        samples = sorted((float(s['timestamp']), int(s['segment'])) for s in payload['samples'])
    except (TypeError, KeyError, ValueError):
        warnings.append('device-motion could not be read, so every keyframe is taken as one tracking segment')
        return []
    return samples


def segment_at(samples, t):
    if not samples:
        return 0
    best = min(samples, key=lambda s: abs(s[0] - t))
    return best[1]


def read_capture(bundle, meta):
    """
    The keyframes the bundle names, checked as the capture contract defines them. Returns the
    usable ones (pose in the capture world, OpenGL camera axes, column-major), the refusal counts by
    reason, and warnings. One tracking segment is kept: the one with the most keyframes.
    """
    raw = bundle.read('manifest.json')
    if hashlib.sha256(raw).hexdigest() != meta['captureManifestSha256']:
        raise damaged('manifest.json is not the capture manifest bundle.json names')
    try:
        manifest = json.loads(raw)
    except ValueError:
        raise damaged('manifest.json is not JSON') from None
    if not isinstance(manifest, dict) or manifest.get('schemaVersion') != 2 or not isinstance(manifest.get('streams'), list):
        raise Failure('unsupported_format', 'the capture manifest is not a version 2 capture manifest')
    if manifest.get('sessionId') != meta['sessionId']:
        raise damaged('bundle.json and the capture manifest name different sessions')
    warnings = []
    metadata = manifest.get('metadata') if isinstance(manifest.get('metadata'), dict) else {}
    camera = metadata.get('camera')
    if camera is None:
        warnings.append("the capture does not state its camera convention; read as the contract's OpenGL, image-readout convention")
    elif not isinstance(camera, dict) or camera.get('convention') != 'opengl' or camera.get('frame') != 'image-readout':
        raise Failure('unsupported_format', 'the capture uses a camera convention this route does not read')
    streams = {}
    for stream in manifest['streams']:
        if isinstance(stream, dict) and isinstance(stream.get('kind'), str):
            streams.setdefault(stream['kind'], stream)
    frames_declared = manifest.get('coordinateFrames') if isinstance(manifest.get('coordinateFrames'), list) else []

    rgb_stream = streams.get('rgb-keyframes')
    depth_stream = streams.get('depth-keyframes')
    if rgb_stream is None or depth_stream is None:
        raise damaged('the capture has no rgb-keyframes or depth-keyframes stream')
    rgb_payload = stream_payload(bundle, rgb_stream)
    depth_payload = stream_payload(bundle, depth_stream)
    if rgb_payload is None or depth_payload is None:
        raise damaged('the bundle does not carry the keyframe indexes')
    rgb_index = frame_list(rgb_payload, 'rgb-keyframes')
    depth_index = frame_list(depth_payload, 'depth-keyframes')
    world = frame_transform(frames_declared, rgb_stream.get('frameId'), warnings, 'rgb-keyframes')
    samples = tracking_segments(bundle, streams, warnings)

    wanted = set(meta['keyframes'])
    entries = [e for e in rgb_index if e.get('id') in wanted]
    if len(entries) != len(wanted):
        raise damaged('bundle.json names keyframes the rgb-keyframes index does not list')
    depth_of = {}
    for e in depth_index:
        depth_of.setdefault(e.get('rgbKeyframeId'), e)

    refused = Counter()
    accepted = []
    for e in entries:
        try:
            state = e.get('trackingState')
            if state not in TRACKING_STATES:
                raise Refused('bad-tracking-state')
            if state != 'tracking':
                raise Refused(f'tracking-{state}')
            pose = matrix(e.get('pose'))
            if pose is None or not rigid(pose):
                raise Refused('pose-not-rigid')
            k = intrinsics(e.get('intrinsics'))
            w, h, t = e.get('width'), e.get('height'), e.get('timestamp')
            if not size(w) or not size(h) or max(w, h) > MAX_LONG_EDGE or not number(t) or t < 0:
                raise Refused('bad-frame-fields')
            image = bundle.artifact(sha_of(e.get('image')) or '')
            if image is None:
                raise Refused('image-missing')
            kind = image_type(image)
            if kind is None:
                raise Refused('image-unsupported')
            if image_dimensions(kind, image) != (w, h):
                raise Refused('image-size-mismatch')
            d = depth_of.get(e['id'])
            if d is None:
                raise Refused('no-depth')
            depth_k = intrinsics(d.get('intrinsics'))
            dw, dh = d.get('width'), d.get('height')
            if not size(dw) or not size(dh) or dw * dh > MAX_DEPTH_PIXELS:
                raise Refused('bad-depth-fields')
            depth = bundle.artifact(sha_of(d.get('depth')) or '')
            if depth is None:
                raise Refused('depth-missing')
            if len(depth) != dw * dh * 2:
                raise Refused('depth-size-mismatch')
            confidence = None
            if d.get('confidence') is not None:
                confidence = bundle.artifact(sha_of(d['confidence']) or '')
                if confidence is None or len(confidence) != dw * dh:
                    raise Refused('confidence-mismatch')
        except Refused as reason:
            refused[str(reason)] += 1
            continue
        accepted.append({
            'id': e['id'],
            't': float(t),
            'segment': segment_at(samples, float(t)),
            'k': k,
            'wh': [w, h],
            'image': image,
            'imageType': kind,
            # Camera-to-world in the capture's root frame, OpenGL camera axes, row-major.
            'pose': multiply(world, pose),
            'depth': depth,
            'depthWh': [dw, dh],
            'depthK': depth_k,
            'confidence': confidence,
            'provenance': DEPTH_PROVENANCE.get(d.get('kind'), 'unknown'),
        })

    found = Counter(f['segment'] for f in accepted)
    if len(found) > 1:
        keep = found.most_common(1)[0][0]
        refused['other-tracking-segment'] += sum(n for s, n in found.items() if s != keep)
        accepted = [f for f in accepted if f['segment'] == keep]
        warnings.append(f'{len(found)} tracking segments; only the one with the most keyframes was fused, because nothing shows the others share its frame')
    accepted.sort(key=lambda f: f['t'])
    return {'sessionId': manifest['sessionId'], 'frames': accepted, 'refused': refused, 'warnings': warnings}


# ---------------------------------------------------------------- the conversion


def convert(request, input_root, attempt_root, report, warn):
    primary, _ = verify_input(request, input_root, ('.scanbundle',), 'a capture bundle (.scanbundle)')
    profile = resolve_profile(request['profile'])
    report['resolvedProfile'] = profile
    limits = profile['master']['budget']
    report['budgets']['limits'] = limits
    report['units'] = {
        'source': {'system': 'metric', 'metresPerUnit': 1.0, 'evidence': 'file-header'},
        'normalizedTo': 'metres-y-up',
        'normalizations': [],
    }

    bundle = Bundle(os.path.join(input_root, primary))
    meta = read_bundle_manifest(bundle)
    capture = read_capture(bundle, meta)
    for line in capture['warnings']:
        warn('capture', line, 'info')
    factor = meta['depthRangeFactor']
    report['units']['normalizations'].append({
        'kind': 'frame',
        'value': f"capture world of session {meta['sessionId'][:64]} (Y up, metres), not re-centred: the scan node's transform places it",
    })
    if factor is not None:
        report['units']['normalizations'].append({'kind': 'depth-range-factor', 'value': f'{factor} (every depth reading multiplied by it)'})
    else:
        warn('depth-range-factor-not-applied', 'No depth range factor was given, so depth is used as the device recorded it.', 'info')
    if profile.get('delivery'):
        warn('delivery-not-produced', f"This route writes the master only; no {profile['delivery']['tier']} delivery file was made.", 'info')

    import fusion

    reduce = profile['reduction'] == 'allowed-and-reported'
    made = fusion.reconstruct(
        capture['frames'],
        scratch=os.path.join(attempt_root, 'scratch'),
        depth_scale=factor if factor is not None else 1.0,
        target_triangles=TARGET_TRIANGLES if reduce else None,
        texture_px=TEXTURE_PX,
        extras={'capture': {'sessionId': meta['sessionId'], 'manifestSha256': meta['captureManifestSha256']}},
    )
    refused = capture['refused'] + Counter(made['skipped'])
    report['coverage'] = [{'kind': 'keyframe', 'count': made['frames'], 'accounting': 'in-output'}] + [
        {'kind': f'keyframe:{reason}', 'count': n, 'accounting': 'reported-dropped'} for reason, n in sorted(refused.items())
    ]
    left_out = meta['keyframesUsable'] - len(meta['keyframes'])
    if left_out > 0:
        report['coverage'].append({'kind': 'keyframe:left-out-for-size', 'count': left_out, 'accounting': 'reported-dropped'})
    unusable = meta['keyframesListed'] - meta['keyframesUsable']
    if unusable > 0:
        report['coverage'].append({'kind': 'keyframe:not-packed', 'count': unusable, 'accounting': 'reported-dropped'})
    if refused:
        warn('keyframes-refused', f"{sum(refused.values())} keyframes were not fused: " + ', '.join(f'{n} {r}' for r, n in sorted(refused.items())) + '.', 'info')
    if made['frames'] == 0 or made['triangles'] == 0:
        raise Failure('converter_output_invalid', 'no surface was reconstructed: no keyframe had depth that could be fused')
    if made['simplifiedFrom'] is not None:
        report['reductions'].append({'kind': 'mesh-simplify', 'ratio': round(made['triangles'] / made['simplifiedFrom'], 6), 'measuredSampledDeviationMm': None})

    classes = made['provenance']
    if 'inferred' in classes:
        warn('inferred-surface', f"{classes['inferred']['areaM2']} m² of the surface was fused from depth the device smoothed or filled, not raw readings (node 'inferred').", 'review')
    if 'unknown' in classes:
        warn('depth-origin-unknown', f"{classes['unknown']['areaM2']} m² of the surface was fused from depth whose origin the capture does not state (node 'unknown').", 'review')
    warn('reconstruction-estimate', 'A fused estimate of the surfaces the camera saw, not a measured model: check walls and dimensions against the room before relying on them. Glass and mirrors are not handled.', 'review')
    if made['texelsWithoutPhoto'] > 0.05:
        warn('texture-gaps', f"{round(made['texelsWithoutPhoto'] * 100, 1)}% of the surface was seen by no keyframe photo; its colour is copied from the nearest seen texel.", 'info')

    output = os.path.join(attempt_root, 'output', 'model.glb')
    with open(output, 'wb') as handle:
        handle.write(made['glb'])
    measured = measure_glb(made['glb'])
    over = exceeded(limits, measured)
    report['budgets']['measured'], zero = reportable(measured)
    report['budgets']['exceeded'] = over
    if zero:
        warn('budget-zero', 'Not in the file, reported as 1 because the schema needs positive figures: ' + ', '.join(zero) + '.', 'info')
    if over:
        os.remove(output)
        raise Failure('resource_budget_exceeded', '; '.join(over))
    digest = hashlib.sha256(made['glb']).hexdigest()
    report['outputSha256'] = {'model.glb': digest}
    return [{'role': 'master', 'path': 'model.glb', 'bytes': len(made['glb']), 'sha256': digest, 'mediaType': 'model/gltf-binary'}]


def tools():
    """The adapter's files and the packages it ran, each with the wheel hash the image installed."""
    entries = []
    for name in ('adapter.py', 'fusion.py'):
        with open(os.path.join(HERE, name), 'rb') as handle:
            entries.append({'name': f'reconstruction-{name}', 'version': CONTRACT_VERSION, 'sha256OrImageDigest': hashlib.sha256(handle.read()).hexdigest()})
    lock = os.environ.get('IMPORT_RECONSTRUCTION_LOCK')
    if lock and os.path.isfile(lock):
        with open(lock, encoding='utf-8') as handle:
            for found in re.finditer(r'^([A-Za-z0-9_.-]+)==(\S+)\s*\\\s*\n\s*--hash=sha256:([0-9a-f]{64})', handle.read(), re.M):
                entries.append({'name': found.group(1), 'version': found.group(2), 'sha256OrImageDigest': found.group(3)})
    return entries


def main():
    packages = os.environ.get('IMPORT_RECONSTRUCTION_PACKAGES')
    if packages:
        sys.path.insert(0, packages)
    run(ROUTE, tools, convert, 'none')


if __name__ == '__main__':
    main()
