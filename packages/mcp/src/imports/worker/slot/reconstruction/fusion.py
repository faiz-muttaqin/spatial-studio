"""Posed RGB-D keyframes to one textured GLB, for adapter.py: the default profile PR #55 measured.

Open3D TSDF fusion of the device's depth with the phone's own poses (2 cm voxels, truncation of four
voxels, depth to 5 m, confidence at least 128 where the capture has it, pixels beside a depth jump
dropped), small fragments removed, simplification to the target per provenance class, an xatlas UV
atlas and a texture baked from the keyframe photos, written as a GLB in the capture's world frame:
metres, Y up, not re-centred, one node per provenance class.

Provenance follows the depth: frames whose depth the capture calls raw are measured, smoothed ones
inferred, the rest unknown. Measured frames are fused first; a later class only adds surface where
the earlier ones have none, so it cannot move measured surface.

Ported from tools/reconstruction-bench (fuse.py, to_glb.py, glb.py) without OpenCV: images are
decoded by Open3D, the atlas's unseen texels take the nearest seen colour through Open3D's
nearest-neighbour search, and the atlas is encoded by Open3D. Needs numpy, open3d, xatlas and
fast_simplification, from the image's locked wheels.
"""

import json
import os
import struct
import time
from collections import Counter

import fast_simplification
import numpy as np
import open3d as o3d
import xatlas

UNKNOWN, INFERRED, MEASURED = 0, 1, 2
NAMES = ('unknown', 'inferred', 'measured')
BY_NAME = {name: i for i, name in enumerate(NAMES)}
PRIORITY = (MEASURED, INFERRED, UNKNOWN)

VOXEL_M = 0.02
TRUNCATION_VOXELS = 4.0
MAX_DEPTH_M = 5.0
MIN_CONFIDENCE = 128
MIN_WEIGHT = 1.0
# About 80 kB each; the grid grows past it and the surface is the same (#55: 305 MB, not 1.7 GB).
INITIAL_BLOCKS = 2000
JPEG_QUALITY = 88
# Photos are decoded once and kept while they fit in this; past it, each is decoded when it is used.
PHOTO_CACHE_BYTES = 256 * 1024 * 1024
THREADS = max(1, int(os.environ.get('OMP_NUM_THREADS', '2')))
# OpenGL camera axes (+Y up, -Z forward) to computer-vision axes (+Y down, +Z forward).
FLIP = np.diag([1.0, -1.0, -1.0, 1.0])

o3d.utility.set_verbosity_level(o3d.utility.VerbosityLevel.Error)


class Photos:
    """Keyframe photos decoded by Open3D from the bundle's bytes, through one scratch file at a time."""

    def __init__(self, frames, scratch):
        self.frames = frames
        self.scratch = scratch
        pixels = sum(f['wh'][0] * f['wh'][1] for f in frames)
        self.cache = {} if pixels * 3 <= PHOTO_CACHE_BYTES else None

    def get(self, index):
        if self.cache is not None and index in self.cache:
            return self.cache[index]
        frame = self.frames[index]
        path = os.path.join(self.scratch, f'photo.{frame["imageType"]}')
        with open(path, 'wb') as handle:
            handle.write(frame['image'])
        try:
            image = np.asarray(o3d.io.read_image(path))
        finally:
            os.remove(path)
        w, h = frame['wh']
        if image.ndim == 2:
            image = np.repeat(image[..., None], 3, 2)
        if image.shape[:2] != (h, w) or image.dtype != np.uint8 or image.shape[2] < 3:
            return None
        image = np.ascontiguousarray(image[..., :3])
        if self.cache is not None:
            self.cache[index] = image
        return image


def depth_metres(frame, depth_scale):
    """The frame's depth in metres, with the range factor, confidence and depth-jump pixels applied."""
    w, h = frame['depthWh']
    d = np.frombuffer(frame['depth'], '<u2').reshape(h, w).astype(np.float32) / 1000.0
    d *= np.float32(depth_scale)
    if frame['confidence'] is not None:
        d[np.frombuffer(frame['confidence'], np.uint8).reshape(h, w) < MIN_CONFIDENCE] = 0
    d[d > MAX_DEPTH_M] = 0
    # Inverse depth is linear across the image on any plane, whatever its slope, so a jump in it
    # marks a pixel that mixes foreground and background (#55: comparing depths drops floors).
    q = np.where(d > 0, 1 / np.maximum(d, 1e-3), 0)
    bad = np.zeros(d.shape, bool)
    for axis in (0, 1):
        a, b = np.roll(q, 1, axis), np.roll(q, -1, axis)
        bad |= (a > 0) & (b > 0) & (np.abs(a + b - 2 * q) * d > 0.05)
    return np.where(bad, 0, d).astype(np.float32)


def camera_to_world(frame):
    """The pose in computer-vision camera axes, as Open3D expects."""
    return np.asarray(frame['pose'], np.float64) @ FLIP


def intrinsic_tensor(k):
    return o3d.core.Tensor(np.array([[k[0], 0, k[2]], [0, k[1], k[3]], [0, 0, 1.0]]))


def integrate(items, skipped):
    """One TSDF over the given (depth, intrinsics, camera-to-world) items; an empty mesh if none fused."""
    grid = o3d.t.geometry.VoxelBlockGrid(
        ('tsdf', 'weight'), (o3d.core.float32, o3d.core.float32), ((1), (1)),
        VOXEL_M, 16, INITIAL_BLOCKS, o3d.core.Device('CPU:0'),
    )
    used = 0
    for d, k, pose in items:
        if not (d > 0).any():
            skipped['no-valid-depth'] += 1
            continue
        kt = intrinsic_tensor(k)
        extrinsic = o3d.core.Tensor(np.linalg.inv(pose))
        image = o3d.t.geometry.Image(np.ascontiguousarray(d))
        try:
            blocks = grid.compute_unique_block_coordinates(image, kt, extrinsic, 1.0, MAX_DEPTH_M, TRUNCATION_VOXELS)
        except RuntimeError as error:
            # Open3D looks for blocks on a grid of pixels and aborts when none of them has depth.
            if 'No block is touched' not in str(error):
                raise
            skipped['too-little-depth'] += 1
            continue
        grid.integrate(blocks, image, kt, extrinsic, 1.0, MAX_DEPTH_M, TRUNCATION_VOXELS)
        used += 1
    if not used:
        return o3d.geometry.TriangleMesh(), 0
    return grid.extract_triangle_mesh(weight_threshold=MIN_WEIGHT).to_legacy(), used


def drop_small(mesh):
    if len(mesh.triangles):
        labels, counts, _ = mesh.cluster_connected_triangles()
        mesh.remove_triangles_by_mask(np.asarray(counts)[np.asarray(labels)] < 50)
        mesh.remove_unreferenced_vertices()
    return mesh


def raycaster(vertices, faces):
    scene = o3d.t.geometry.RaycastingScene(nthreads=THREADS)
    scene.add_triangles(o3d.core.Tensor(vertices.astype(np.float32)), o3d.core.Tensor(faces.astype(np.uint32)))
    return scene


def mask_covered(accepted, d, k, pose):
    """Zero the pixels of `d` whose ray already meets the accepted surface."""
    u, v = np.meshgrid(np.arange(d.shape[1]), np.arange(d.shape[0]))
    dirs = np.stack([(u - k[2]) / k[0], (v - k[3]) / k[1], np.ones(u.shape)], -1) @ pose[:3, :3].T
    rays = np.concatenate([np.broadcast_to(pose[:3, 3], dirs.shape), dirs], -1).astype(np.float32)
    hit = np.isfinite(accepted.cast_rays(o3d.core.Tensor(rays), nthreads=THREADS)['t_hit'].numpy())
    return np.where(hit, 0, d).astype(np.float32)


def fuse(frames, depth_scale):
    """The fused mesh and a provenance label per triangle; measured first, then the others as fill."""
    skipped = Counter()
    by_label = {}
    for frame in frames:
        label = BY_NAME[frame['provenance']]
        by_label.setdefault(label, []).append((depth_metres(frame, depth_scale), frame['depthK'], camera_to_world(frame)))
    mesh = o3d.geometry.TriangleMesh()
    labels = np.zeros(0, np.uint8)
    fused = 0
    for label in PRIORITY:
        items = by_label.get(label)
        if not items:
            continue
        if len(mesh.triangles):
            accepted = raycaster(np.asarray(mesh.vertices), np.asarray(mesh.triangles))
            part, used = integrate(((mask_covered(accepted, d, k, pose), k, pose) for d, k, pose in items), skipped)
            if len(part.triangles):
                centres = np.asarray(part.vertices)[np.asarray(part.triangles)].mean(1).astype(np.float32)
                near = accepted.compute_distance(o3d.core.Tensor(centres)).numpy() < 2 * VOXEL_M
                part.remove_triangles_by_mask(near)
        else:
            part, used = integrate(items, skipped)
        part = drop_small(part)
        fused += used
        mesh += part
        labels = np.concatenate([labels, np.full(len(part.triangles), label, np.uint8)])
    vertices = np.asarray(mesh.vertices).astype(np.float32)
    faces = np.asarray(mesh.triangles).astype(np.int32)
    return vertices, faces, labels, fused, skipped


def simplify_by_class(v, f, labels, target):
    """Each provenance class simplified on its own, so no triangle mixes classes."""
    out_v, out_f, out_l, base = [], [], [], 0
    for value in PRIORITY:
        part = f[labels == value]
        if not len(part):
            continue
        used, local = np.unique(part, return_inverse=True)
        pv, pf = v[used].astype(np.float32), local.reshape(-1, 3).astype(np.int32)
        want = max(4, round(target * len(part) / len(f))) if target and len(f) > target else len(part)
        if len(pf) > want:
            pv, pf = fast_simplification.simplify(pv, pf, target_count=want)
        pf = pf[(pf[:, 0] != pf[:, 1]) & (pf[:, 1] != pf[:, 2]) & (pf[:, 0] != pf[:, 2])]
        if not len(pf):
            continue
        out_v.append(pv.astype(np.float32))
        out_f.append(pf + base)
        out_l.append(np.full(len(pf), value, np.uint8))
        base += len(pv)
    return np.concatenate(out_v), np.concatenate(out_f).astype(np.int32), np.concatenate(out_l)


def vertex_normals(v, f):
    face = np.cross(v[f[:, 1]] - v[f[:, 0]], v[f[:, 2]] - v[f[:, 0]])
    n = np.zeros_like(v, dtype=np.float64)
    for i in range(3):
        np.add.at(n, f[:, i], face)
    length = np.linalg.norm(n, axis=1, keepdims=True)
    return np.where(length > 1e-12, n / np.maximum(length, 1e-12), [0, 0, 1]).astype(np.float32)


def project(points, k, pose):
    """Pixel coordinates (integer pixel centres) and depth of world points in a computer-vision camera."""
    w2c = np.linalg.inv(pose)
    c = points @ w2c[:3, :3].T + w2c[:3, 3]
    z = np.maximum(c[:, 2], 1e-9)
    return c[:, 0] / z * k[0] + k[2], c[:, 1] / z * k[1] + k[3], c[:, 2]


def bilinear(image, u, v):
    x, y = u.astype(int), v.astype(int)
    fx, fy = (u - x)[:, None], (v - y)[:, None]
    i = image.astype(np.float32)
    return (i[y, x] * (1 - fx) + i[y, x + 1] * fx) * (1 - fy) + (i[y + 1, x] * (1 - fx) + i[y + 1, x + 1] * fx) * fy


def bake(frames, photos, v, f, n, uv, size, skipped):
    """
    Blend the best views per texel, weighted by angle, distance and image border, with an occlusion
    test. Returns the atlas and the share of surface texels no photo saw; unseen texels take the
    nearest seen colour. Rows are baked in bands, so memory does not grow with the atlas squared.
    """
    flat = raycaster(np.concatenate([uv * size, np.zeros((len(uv), 1))], 1), f)
    solid = raycaster(v, f)
    image = np.zeros((size, size, 3), np.uint8)
    seen = np.zeros((size, size), bool)
    surface = 0
    usable = []
    for i, frame in enumerate(frames):
        photo = photos.get(i)
        if photo is None:
            skipped['image-undecodable'] += 1
        else:
            usable.append(i)
    band = min(size, 256)
    for y0 in range(0, size, band):
        rows = min(band, size - y0)
        rays = np.zeros((rows, size, 6), np.float32)
        rays[..., 0] = np.arange(size, dtype=np.float32)[None] + 0.5
        rays[..., 1] = np.arange(y0, y0 + rows, dtype=np.float32)[:, None] + 0.5
        rays[..., 2] = -1
        rays[..., 5] = 1
        hit = flat.cast_rays(o3d.core.Tensor(rays), nthreads=THREADS)
        tri = hit['primitive_ids'].numpy()
        on = tri != 0xFFFFFFFF
        bary = hit['primitive_uvs'].numpy()[on]
        del hit, rays
        surface += int(on.sum())
        if not on.any():
            continue
        w = np.stack([1 - bary.sum(1), bary[:, 0], bary[:, 1]], 1).astype(np.float32)[..., None]
        corners = f[tri[on]]
        p, nn = (v[corners] * w).sum(1), (n[corners] * w).sum(1)
        nn /= np.linalg.norm(nn, axis=1, keepdims=True) + 1e-9
        acc = np.zeros((len(p), 3), np.float32)
        total = np.zeros(len(p), np.float32)
        best = np.zeros(len(p), np.float32)
        for i in usable:
            frame = frames[i]
            c = camera_to_world(frame)
            u, q, z = project(p, frame['k'], c)
            ww, hh = frame['wh']
            ray = p - c[:3, 3]
            dist = np.linalg.norm(ray, axis=1)
            cos = -(ray * nn).sum(1) / np.maximum(dist, 1e-6)
            ok = np.where((z > 0.1) & (u > 2) & (q > 2) & (u < ww - 3) & (q < hh - 3) & (cos > 0.2))[0]
            if not len(ok):
                continue
            r = np.concatenate([np.repeat(c[None, :3, 3], len(ok), 0), ray[ok]], 1).astype(np.float32)
            ok = ok[solid.cast_rays(o3d.core.Tensor(r), nthreads=THREADS)['t_hit'].numpy() > 1 - 0.02 / np.maximum(dist[ok], 0.3)]
            if not len(ok):
                continue
            border = np.minimum.reduce([u[ok], q[ok], ww - u[ok], hh - q[ok]]) / (0.15 * hh)
            weight = (cos[ok] / np.maximum(dist[ok], 0.4)) ** 2 * np.clip(border, 0.05, 1)
            weight = np.where(weight > 0.5 * best[ok], weight**3, 0)  # near-winner-takes-all keeps detail sharp
            acc[ok] += bilinear(photos.get(i), u[ok], q[ok]) * weight[:, None]
            total[ok] += weight
            best[ok] = np.maximum(best[ok], np.cbrt(weight))
        rr, cc = np.where(on)
        good = total > 0
        image[rr[good] + y0, cc[good]] = (acc[good] / total[good, None]).clip(0, 255)
        seen[rr[good] + y0, cc[good]] = True
    seen_count = int(seen.sum())
    if seen_count:
        known = np.argwhere(seen).astype(np.float32)
        unknown = np.argwhere(~seen).astype(np.float32)
        if len(unknown):
            search = o3d.core.nns.NearestNeighborSearch(o3d.core.Tensor(known))
            search.knn_index()
            nearest, _ = search.knn_search(o3d.core.Tensor(unknown), 1)
            source = known[nearest.numpy()[:, 0].astype(np.int64)].astype(np.int64)
            target = unknown.astype(np.int64)
            image[target[:, 0], target[:, 1]] = image[source[:, 0], source[:, 1]]
    return image, 1 - seen_count / max(surface, 1)


def encode_jpeg(image, scratch):
    path = os.path.join(scratch, 'atlas.jpg')
    if not o3d.io.write_image(path, o3d.geometry.Image(np.ascontiguousarray(image)), JPEG_QUALITY):
        raise RuntimeError('Open3D could not encode the atlas')
    try:
        with open(path, 'rb') as handle:
            return handle.read()
    finally:
        os.remove(path)


def provenance_summary(v, f, labels):
    a, b, c = (v[f[:, i]].astype(np.float64) for i in range(3))
    area = np.linalg.norm(np.cross(b - a, c - a), axis=1) / 2
    return {
        NAMES[k]: {'triangles': int((labels == k).sum()), 'areaM2': round(float(area[labels == k].sum()), 3)}
        for k in PRIORITY
        if (labels == k).any()
    }


def write_glb(vertices, normals, faces, labels, uv, jpeg, extras):
    """A GLB with shared vertex data and one named node per provenance class; numpy only."""
    views, accessors, blobs = [], [], []

    def add(data, target=None):
        offset = sum(len(b) for b in blobs)
        blobs.append(data + b'\0' * (-len(data) % 4))
        views.append({'buffer': 0, 'byteOffset': offset, 'byteLength': len(data), **({'target': target} if target else {})})
        return len(views) - 1

    def accessor(array, component, kind, target, **more):
        accessors.append({
            'bufferView': add(np.ascontiguousarray(array).tobytes(), target),
            'componentType': component, 'count': len(array), 'type': kind, **more,
        })
        return len(accessors) - 1

    v = np.asarray(vertices, '<f4')
    attributes = {
        'POSITION': accessor(v, 5126, 'VEC3', 34962, min=v.min(0).tolist(), max=v.max(0).tolist()),
        'NORMAL': accessor(np.asarray(normals, '<f4'), 5126, 'VEC3', 34962),
        'TEXCOORD_0': accessor(np.asarray(uv, '<f4'), 5126, 'VEC2', 34962),
    }
    meshes, nodes = [], []
    for value in sorted(set(np.asarray(labels).tolist()), reverse=True):
        indices = accessor(np.asarray(faces)[labels == value].astype('<u4').reshape(-1), 5125, 'SCALAR', 34963)
        tag = {'provenance': NAMES[value]}
        meshes.append({'name': NAMES[value], 'primitives': [{'attributes': attributes, 'indices': indices, 'material': 0, 'extras': tag}]})
        nodes.append({'name': NAMES[value], 'mesh': len(meshes) - 1, 'extras': tag})
    document = {
        'asset': {'version': '2.0', 'generator': 'spatial-studio reconstruction (open3d-tsdf)'},
        'scene': 0,
        'scenes': [{'nodes': list(range(len(nodes))), 'extras': extras}],
        'nodes': nodes,
        'meshes': meshes,
        'materials': [{
            'pbrMetallicRoughness': {'metallicFactor': 0, 'roughnessFactor': 1, 'baseColorTexture': {'index': 0}},
            'doubleSided': True,
        }],
        'accessors': accessors,
        'bufferViews': views,
    }
    document['images'] = [{'bufferView': add(jpeg), 'mimeType': 'image/jpeg'}]
    document['samplers'] = [{}]
    document['textures'] = [{'source': 0, 'sampler': 0}]
    binary = b''.join(blobs)
    document['buffers'] = [{'byteLength': len(binary)}]
    head = json.dumps(document, separators=(',', ':')).encode()
    head += b' ' * (-len(head) % 4)
    return (
        struct.pack('<III', 0x46546C67, 2, 28 + len(head) + len(binary))
        + struct.pack('<II', len(head), 0x4E4F534A) + head
        + struct.pack('<II', len(binary), 0x004E4942) + binary
    )


def reconstruct(frames, scratch, depth_scale, target_triangles, texture_px, extras):
    """
    Fuse, simplify (when `target_triangles` is set), unwrap, bake and write. Returns the GLB and what
    went into it; a frame that could not be used is counted in `skipped` with its reason.
    """
    os.makedirs(scratch, exist_ok=True)
    stages = {}
    started = time.monotonic()
    vertices, faces, labels, fused, skipped = fuse(frames, depth_scale)
    stages['fuseS'] = round(time.monotonic() - started, 2)
    result = {'frames': fused, 'skipped': skipped, 'triangles': int(len(faces)), 'simplifiedFrom': None}
    if not len(faces):
        return {**result, 'glb': b'', 'provenance': {}, 'texelsWithoutPhoto': 1.0, 'stages': stages}
    before = len(faces)
    if target_triangles and before > target_triangles:
        vertices, faces, labels = simplify_by_class(vertices, faces, labels, target_triangles)
        result['simplifiedFrom'] = int(before)
    normals = vertex_normals(vertices, faces)
    stages['simplifyS'] = round(time.monotonic() - started - stages['fuseS'], 2)
    mark = time.monotonic()
    remap, unwrapped, uv = xatlas.parametrize(vertices, faces.astype(np.uint32), normals)
    unwrapped = unwrapped.astype(np.int32)
    if unwrapped.shape != faces.shape or not (remap[unwrapped] == faces).all():
        raise RuntimeError('xatlas changed the triangle order, so provenance labels would no longer line up')
    vertices, normals, faces = vertices[remap], normals[remap], unwrapped
    stages['unwrapS'] = round(time.monotonic() - mark, 2)
    mark = time.monotonic()
    photos = Photos(frames, scratch)
    atlas, unseen = bake(frames, photos, vertices, faces, normals, uv, texture_px, skipped)
    jpeg = encode_jpeg(atlas, scratch)
    del atlas
    stages['bakeS'] = round(time.monotonic() - mark, 2)
    classes = provenance_summary(vertices, faces, labels)
    scene_extras = {
        'units': 'm',
        'method': 'tsdf-fusion',
        'frame': 'capture world, Y up, not re-centred',
        'inferred': True if (labels == INFERRED).any() else False if (labels == MEASURED).all() else None,
        'provenance': classes,
        'texture': {'size': texture_px, 'photos': len(frames), 'texelsWithoutPhoto': round(unseen, 4)},
        **extras,
    }
    glb = write_glb(vertices, normals, faces, labels, uv, jpeg, scene_extras)
    return {
        **result,
        'glb': glb,
        'triangles': int(len(faces)),
        'provenance': classes,
        'texelsWithoutPhoto': round(unseen, 4),
        'stages': stages,
    }
