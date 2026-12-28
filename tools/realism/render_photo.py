"""Turn a GLB (for example a Pascal scene) into a photo-like picture with Blender Cycles.

    python tools/realism/render_photo.py house.glb -o house.png --look golden
    blender -b -P tools/realism/render_photo.py -- house.glb -o house.png

Cameras use glTF coordinates (Y up, metres) and a vertical field of view, the same as Pascal's
`view_scene`, so one camera gives both the model view and the photo. See tools/realism/README.md.
"""

import argparse
import json
import math
import os
import random
import sys

import bmesh
import bpy
from mathutils import Vector

# Sun azimuth is measured clockwise from -Z (the top of a Pascal plan) seen from above. When a look
# leaves it at None, the sun comes from 40 degrees beside the camera, which gives readable shadows.
LOOKS = {
    "noon": dict(elevation=52, sun=3.2, colour=(1.0, 0.96, 0.91), angle=0.6, sky=0.07, exposure=0.0, lamps=0),
    "golden": dict(elevation=11, sun=6.0, colour=(1.0, 0.58, 0.28), angle=2.0, sky=0.06, exposure=0.25, lamps=0),
    "overcast": dict(elevation=50, sun=0.5, colour=(0.92, 0.95, 1.0), angle=40, sky=None, exposure=0.0, lamps=0),
    "dusk": dict(elevation=2, sun=0.35, colour=(1.0, 0.52, 0.34), angle=3.0, sky=0.12, exposure=0.6, lamps=35),
    "night": dict(elevation=None, sun=0.0, colour=(0.6, 0.7, 1.0), angle=1.0, sky=None, exposure=0.4, lamps=60),
}

WORLD_COLOUR = {"overcast": ((0.62, 0.66, 0.72), 0.85), "night": ((0.012, 0.018, 0.04), 1.0)}

SEED = 7

# The camera frames these when the model names them, so a stray object does not push it far away.
SHELL_KINDS = {"wall", "slab", "roof", "roof-segment", "ceiling", "stair", "column"}


def parse_arguments():
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else sys.argv[1:]
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("input", help="GLB or glTF file")
    parser.add_argument("-o", "--out", default="photo.png")
    parser.add_argument("--look", choices=sorted(LOOKS), default="noon")
    parser.add_argument("--sun-azimuth", type=float)
    parser.add_argument("--sun-elevation", type=float)
    parser.add_argument("--camera", type=vector, help="x,y,z (glTF coordinates)")
    parser.add_argument("--target", type=vector, help="x,y,z (glTF coordinates)")
    parser.add_argument("--fov", type=float, default=40, help="vertical field of view, degrees")
    parser.add_argument("--from", dest="side", choices=["corner", "front", "back", "left", "right"], default="corner")
    parser.add_argument("--eye-elevation", type=float, default=16, help="framing angle above the target, degrees")
    parser.add_argument("--size", default="1600x1000")
    parser.add_argument("--samples", type=int, default=128)
    parser.add_argument("--exposure", type=float, help="EV added to the look's exposure")
    parser.add_argument("--hdri", help="equirectangular .hdr or .exr used as the sky")
    parser.add_argument("--ground", choices=["soil", "wet", "plain", "none"], default="soil")
    parser.add_argument("--haze", type=float, default=0.0, help="volume density, try 0.002")
    parser.add_argument("--clouds", type=float, default=0.0, help="sky cloud cover, 0 to 1")
    parser.add_argument("--dof", type=float, default=0.0, help="aperture f-stop, 0 is off")
    parser.add_argument("--particles", choices=["none", "dust", "rain"], default="none")
    parser.add_argument("--motion-blur", type=float, default=0.0, help="camera travel during the exposure, metres")
    parser.add_argument("--lamps", type=float, help="watts per room lamp; 0 turns them off")
    parser.add_argument("--sss", default="", help="material name parts given subsurface scattering, comma separated")
    parser.add_argument("--no-enhance", action="store_true", help="keep flat materials as exported")
    parser.add_argument("--device", choices=["auto", "cpu"], default="auto")
    return parser.parse_args(argv)


def vector(text):
    x, y, z = (float(part) for part in text.split(","))
    return (x, y, z)


def to_blender(point):
    """glTF is Y up; Blender's importer makes it Z up."""
    return Vector((point[0], -point[2], point[1]))


def from_blender(point):
    return (round(point.x, 3), round(point.z, 3), round(-point.y, 3))


def import_model(path):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=path)
    # Room zones are editor overlays, not building parts; their outlines place the room lamps.
    rooms, overlays = [], set()
    for obj in bpy.context.scene.objects:
        if obj.get("kind") == "zone":
            polygon = obj.get("polygon")
            if polygon:
                rooms.append(([tuple(corner) for corner in polygon], obj.matrix_world.translation.z))
            overlays.update(obj.children_recursive)
    for obj in overlays:
        bpy.data.objects.remove(obj, do_unlink=True)
    meshes = [obj for obj in bpy.context.scene.objects if obj.type == "MESH" and not obj.hide_render]
    if not meshes:
        raise SystemExit(f"{path} holds no meshes")
    shell = set()
    for obj in bpy.context.scene.objects:
        if obj.get("kind") in SHELL_KINDS:
            shell.update((obj, *obj.children_recursive))
    return meshes, rooms, [obj for obj in meshes if obj in shell] or meshes


def drop_coincident_faces(meshes):
    """Drop the second face where a surface is built with both (code-authored objects, some roof
    parts, lawns, and every two-sided surface in an older export). Cycles is two-sided already and
    can draw such a pair black."""
    for data in {obj.data for obj in meshes}:
        mesh = bmesh.new()
        mesh.from_mesh(data)
        seen, copies = set(), []
        for face in mesh.faces:
            key = frozenset(tuple(round(value, 4) for value in vert.co) for vert in face.verts)
            if key in seen:
                copies.append(face)
            else:
                seen.add(key)
        if copies:
            bmesh.ops.delete(mesh, geom=copies, context="FACES")
            mesh.to_mesh(data)
        mesh.free()


def corner_points(meshes):
    return [obj.matrix_world @ Vector(corner) for obj in meshes for corner in obj.bound_box]


def bounds(meshes):
    corners = corner_points(meshes)
    low = Vector(min(c[i] for c in corners) for i in range(3))
    high = Vector(max(c[i] for c in corners) for i in range(3))
    return low, high


def principled(material):
    if not material.node_tree:
        return None
    return next((n for n in material.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)


def new_node(tree, kind, **inputs):
    node = tree.nodes.new(kind)
    for name, value in inputs.items():
        node.inputs[name].default_value = value
    return node


def noise(tree, scale, detail=6.0):
    """Noise over world position, so its grain is in metres on every object."""
    position = tree.nodes.new("ShaderNodeNewGeometry")
    node = new_node(tree, "ShaderNodeTexNoise", Scale=scale, Detail=detail)
    tree.links.new(position.outputs["Position"], node.inputs["Vector"])
    return node.outputs["Fac"]


def remap(tree, source, low, high, from_low=0.35, from_high=0.65):
    node = new_node(tree, "ShaderNodeMapRange")
    node.inputs["From Min"].default_value = from_low
    node.inputs["From Max"].default_value = from_high
    node.inputs["To Min"].default_value = low
    node.inputs["To Max"].default_value = high
    tree.links.new(source, node.inputs["Value"])
    return node.outputs["Result"]


def surface_normal(tree, bevel=0.004, grain=None, strength=0.0, depth=0.0):
    """Rounded edges from a shader bevel (no geometry change), then optional fine relief."""
    edge = tree.nodes.new("ShaderNodeBevel")
    edge.inputs["Radius"].default_value = bevel
    if grain is None:
        return edge.outputs["Normal"]
    bump = new_node(tree, "ShaderNodeBump", Strength=strength, Distance=depth)
    tree.links.new(grain, bump.inputs["Height"])
    tree.links.new(edge.outputs["Normal"], bump.inputs["Normal"])
    return bump.outputs["Normal"]


def enhance_material(material):
    """Break up a flat material: varying roughness, fine relief and rounded edges."""
    shader = principled(material)
    if shader is None:
        return
    tree = material.node_tree
    if any(shader.inputs[name].is_linked for name in ("Roughness", "Normal")):
        return
    base = shader.inputs["Roughness"].default_value
    tree.links.new(
        remap(tree, noise(tree, 3.0), max(base - 0.12, 0.04), min(base + 0.08, 1.0)),
        shader.inputs["Roughness"],
    )
    tree.links.new(
        surface_normal(tree, grain=noise(tree, 45.0, 8.0), strength=0.25, depth=0.004),
        shader.inputs["Normal"],
    )


def make_glass(material):
    """Thin architectural glass: reflects at grazing angles and lets sunlight into rooms."""
    tree = material.node_tree
    tree.nodes.clear()
    fresnel = new_node(tree, "ShaderNodeFresnel", IOR=1.45)
    clear = new_node(tree, "ShaderNodeBsdfTransparent", Color=(0.92, 0.96, 0.95, 1))
    mirror = new_node(tree, "ShaderNodeBsdfGlossy", Roughness=0.02)
    mix = tree.nodes.new("ShaderNodeMixShader")
    output = tree.nodes.new("ShaderNodeOutputMaterial")
    tree.links.new(fresnel.outputs[0], mix.inputs["Fac"])
    tree.links.new(clear.outputs[0], mix.inputs[1])
    tree.links.new(mirror.outputs[0], mix.inputs[2])
    tree.links.new(mix.outputs[0], output.inputs["Surface"])


def prepare_materials(meshes, args):
    for obj in meshes:
        if not obj.material_slots:
            fallback = bpy.data.materials.get("pascal-default") or bpy.data.materials.new("pascal-default")
            principled(fallback).inputs["Base Color"].default_value = (0.72, 0.70, 0.66, 1)
            obj.data.materials.append(fallback)
    used = {slot.material for obj in meshes for slot in obj.material_slots if slot.material}
    subsurface = [part.strip().lower() for part in args.sss.split(",") if part.strip()]
    for material in used:
        name = material.name.lower()
        if "glass" in name or "glazing" in name:
            make_glass(material)
            continue
        shader = principled(material)
        if shader and any(part in name for part in subsurface):
            shader.inputs["Subsurface Weight"].default_value = 1.0
            shader.inputs["Subsurface Radius"].default_value = (1.0, 0.45, 0.25)
            shader.inputs["Subsurface Scale"].default_value = 0.05
        if not args.no_enhance:
            enhance_material(material)


def add_ground(kind, height):
    if kind == "none":
        return
    bpy.ops.mesh.primitive_plane_add(size=40000, location=(0, 0, height))
    ground = bpy.context.object
    material = bpy.data.materials.new("photo-ground")
    tree = material.node_tree
    shader = principled(material)
    colours = {
        "soil": ((0.13, 0.15, 0.065, 1), (0.23, 0.21, 0.12, 1)),
        "wet": ((0.035, 0.035, 0.038, 1), (0.16, 0.15, 0.14, 1)),
        "plain": ((0.28, 0.27, 0.25, 1), (0.34, 0.33, 0.31, 1)),
    }[kind]
    patches = noise(tree, 0.45, 10.0)
    ramp = tree.nodes.new("ShaderNodeValToRGB")
    ramp.color_ramp.elements[0].position, ramp.color_ramp.elements[1].position = 0.35, 0.68
    ramp.color_ramp.elements[0].color, ramp.color_ramp.elements[1].color = colours
    tree.links.new(patches, ramp.inputs["Fac"])
    tree.links.new(ramp.outputs["Color"], shader.inputs["Base Color"])
    low, high = {"soil": (0.85, 0.95), "wet": (0.03, 0.75), "plain": (0.6, 0.75)}[kind]
    tree.links.new(remap(tree, patches, low, high, 0.45, 0.56), shader.inputs["Roughness"])
    bump = new_node(tree, "ShaderNodeBump", Strength=0.5, Distance=0.02)
    tree.links.new(noise(tree, 12.0, 9.0), bump.inputs["Height"])
    tree.links.new(bump.outputs["Normal"], shader.inputs["Normal"])
    ground.data.materials.append(material)


def add_world(args, look, azimuth, elevation):
    world = bpy.data.worlds.new("photo-sky")
    bpy.context.scene.world = world
    tree = world.node_tree
    background = next(n for n in tree.nodes if n.type == "BACKGROUND")
    if args.hdri:
        image = tree.nodes.new("ShaderNodeTexEnvironment")
        image.image = bpy.data.images.load(args.hdri)
        turn = tree.nodes.new("ShaderNodeMapping")
        turn.inputs["Rotation"].default_value[2] = math.radians(azimuth)
        coordinates = tree.nodes.new("ShaderNodeTexCoord")
        tree.links.new(coordinates.outputs["Generated"], turn.inputs["Vector"])
        tree.links.new(turn.outputs["Vector"], image.inputs["Vector"])
        tree.links.new(image.outputs["Color"], background.inputs["Color"])
        background.inputs["Strength"].default_value = 1.0
        return
    if look["sky"] is None:
        colour, strength = WORLD_COLOUR[args.look]
        background.inputs["Color"].default_value = (*colour, 1)
        background.inputs["Strength"].default_value = strength
        colour_socket = None
    else:
        sky = tree.nodes.new("ShaderNodeTexSky")
        sky.sun_disc = False  # the sun lamp draws the light and its soft shadows
        sky.sun_elevation = math.radians(max(elevation, 0.5))
        sky.sun_rotation = math.radians(azimuth)
        colour_socket = sky.outputs["Color"]
        tree.links.new(colour_socket, background.inputs["Color"])
        background.inputs["Strength"].default_value = look["sky"]
    if args.clouds > 0:
        add_clouds(tree, background, colour_socket, args.clouds, look)


def add_clouds(tree, background, sky_socket, cover, look):
    """A cloud layer painted on the sky: it lights the scene but casts no cloud shadows."""
    coordinates = tree.nodes.new("ShaderNodeTexCoord")
    flatten = tree.nodes.new("ShaderNodeMapping")
    flatten.inputs["Scale"].default_value = (1.0, 1.0, 3.5)
    shapes = new_node(tree, "ShaderNodeTexNoise", Scale=1.6, Detail=12.0, Roughness=0.62)
    tree.links.new(coordinates.outputs["Generated"], flatten.inputs["Vector"])
    tree.links.new(flatten.outputs["Vector"], shapes.inputs["Vector"])
    threshold = 0.72 - cover * 0.4
    mask = remap(tree, shapes.outputs["Fac"], 0.0, 1.0, threshold, threshold + 0.14)
    mix = tree.nodes.new("ShaderNodeMix")
    mix.data_type = "RGBA"
    mix.clamp_factor = True
    tree.links.new(mask, mix.inputs["Factor"])
    if sky_socket:
        tree.links.new(sky_socket, mix.inputs["A"])
        brightness = 0.75 / look["sky"]
    else:
        mix.inputs["A"].default_value = background.inputs["Color"].default_value
        brightness = 1.3
    tint = [channel * brightness for channel in look["colour"]]
    mix.inputs["B"].default_value = (*tint, 1)
    tree.links.new(mix.outputs["Result"], background.inputs["Color"])


def add_sun(look, azimuth, elevation):
    if look["sun"] <= 0 or elevation is None:
        return
    light = bpy.data.lights.new("sun", "SUN")
    light.energy = look["sun"]
    light.color = look["colour"]
    light.angle = math.radians(look["angle"])  # a wider sun gives softer shadows
    sun = bpy.data.objects.new("sun", light)
    bpy.context.scene.collection.objects.link(sun)
    a, e = math.radians(azimuth), math.radians(elevation)
    towards_sun = Vector((math.cos(e) * math.sin(a), math.cos(e) * math.cos(a), math.sin(e)))
    sun.rotation_euler = towards_sun.to_track_quat("Z", "Y").to_euler()


def add_room_lamps(rooms, watts):
    if watts <= 0:
        return
    for index, (polygon, floor) in enumerate(rooms):
        x = sum(corner[0] for corner in polygon) / len(polygon)
        z = sum(corner[1] for corner in polygon) / len(polygon)
        light = bpy.data.lights.new(f"room-lamp-{index}", "AREA")
        light.shape, light.size = "DISK", 0.5
        light.energy = watts
        light.color = (1.0, 0.80, 0.58)
        lamp = bpy.data.objects.new(light.name, light)
        bpy.context.scene.collection.objects.link(lamp)
        lamp.location = (x, -z, floor + 2.35)


def add_haze(density, low, high):
    if density <= 0:
        return
    centre = (low + high) / 2
    size = max((high - low).x, (high - low).y) * 8
    bpy.ops.mesh.primitive_cube_add(size=1, location=(centre.x, centre.y, low.z + 15))
    volume = bpy.context.object
    volume.scale = (size, size, 30)
    material = bpy.data.materials.new("photo-haze")
    tree = material.node_tree
    tree.nodes.clear()
    scatter = new_node(tree, "ShaderNodeVolumeScatter", Density=density, Anisotropy=0.6)
    output = tree.nodes.new("ShaderNodeOutputMaterial")
    tree.links.new(scatter.outputs[0], output.inputs["Volume"])
    volume.data.materials.append(material)


def add_particles(kind, eye, target):
    """Instanced dust motes or rain drops in front of the camera; one mesh, many copies."""
    if kind == "none":
        return
    random.seed(SEED)
    rain = kind == "rain"
    scale = max((target - eye).length / 8, 1.0)  # stays visible from further away
    if rain:
        bpy.ops.mesh.primitive_cylinder_add(vertices=6, radius=0.0025 * scale, depth=0.32)
    else:
        bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=1, radius=0.008 * scale)
    seed_object = bpy.context.object
    material = bpy.data.materials.new(f"photo-{kind}")
    shader = principled(material)
    shader.inputs["Base Color"].default_value = (0.75, 0.8, 0.85, 1)
    shader.inputs["Roughness"].default_value = 0.1 if rain else 0.8
    shader.inputs["Alpha"].default_value = 0.25 if rain else 0.8
    shader.inputs["Emission Color"].default_value = (0.8, 0.85, 0.9, 1)
    shader.inputs["Emission Strength"].default_value = 0.25
    seed_object.data.materials.append(material)
    middle = eye.lerp(target, 0.5)
    spread = max((target - eye).length * 0.7, 3.0)
    for index in range(4000 if rain else 900):
        copy = seed_object if index == 0 else seed_object.copy()
        copy.location = middle + Vector(
            (random.uniform(-spread, spread), random.uniform(-spread, spread), random.uniform(-2.0, spread * 0.7))
        )
        if index:
            bpy.context.scene.collection.objects.link(copy)


def add_camera(args, points):
    width, height = (int(part) for part in args.size.lower().split("x"))
    low = Vector(min(p[i] for p in points) for i in range(3))
    high = Vector(max(p[i] for p in points) for i in range(3))
    target = to_blender(args.target) if args.target else (low + high) / 2
    if args.camera:
        eye = to_blender(args.camera)
    else:
        bearing = {"front": 180, "back": 0, "right": 90, "left": 270, "corner": 140}[args.side]
        a, e = math.radians(bearing), math.radians(args.eye_elevation)
        direction = Vector((math.sin(a) * math.cos(e), math.cos(a) * math.cos(e), math.sin(e)))
        right = direction.orthogonal() if abs(direction.z) > 0.999 else Vector((0, 0, 1)).cross(direction)
        right.normalize()
        up = direction.cross(right)
        tan_vertical = math.tan(math.radians(args.fov) / 2)
        tan_horizontal = tan_vertical * width / height
        distance = max(
            (p - target).dot(direction)
            + max(abs((p - target).dot(right)) / tan_horizontal, abs((p - target).dot(up)) / tan_vertical)
            for p in points
        )
        eye = target + direction * distance * 1.15
    camera = bpy.data.cameras.new("photo-camera")
    camera.sensor_fit = "VERTICAL"
    camera.angle_y = math.radians(args.fov)
    camera.clip_end = 100000  # the default 1000 m cuts the ground short of the horizon
    obj = bpy.data.objects.new("photo-camera", camera)
    bpy.context.scene.collection.objects.link(obj)
    bpy.context.scene.camera = obj
    obj.location = eye
    obj.rotation_euler = (target - eye).to_track_quat("-Z", "Y").to_euler()
    if args.dof > 0:
        camera.dof.use_dof = True
        camera.dof.focus_distance = (target - eye).length
        camera.dof.aperture_fstop = args.dof
    scene = bpy.context.scene
    scene.render.resolution_x, scene.render.resolution_y = width, height
    if args.motion_blur > 0:
        sideways = (target - eye).to_track_quat("-Z", "Y") @ Vector((1, 0, 0))
        for frame, offset in ((0, -1), (1, 0), (2, 1)):
            obj.location = eye + sideways * offset * args.motion_blur
            obj.keyframe_insert("location", frame=frame)
        scene.frame_set(1)
        scene.render.use_motion_blur = True
        scene.render.motion_blur_shutter = 1.0
    return eye, target


def configure_render(args, look):
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.samples = args.samples
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.use_denoising = True
    scene.cycles.max_bounces = 10
    scene.cycles.transparent_max_bounces = 16
    scene.cycles.seed = SEED
    scene.cycles.device = "CPU"
    if args.device == "auto":
        preferences = bpy.context.preferences.addons["cycles"].preferences
        for kind in ("METAL", "OPTIX", "CUDA", "HIP", "ONEAPI"):
            try:
                preferences.compute_device_type = kind
            except TypeError:
                continue
            preferences.get_devices()
            gpus = [device for device in preferences.devices if device.type == kind]
            if gpus:
                for device in preferences.devices:
                    device.use = device.type == kind
                scene.cycles.device = "GPU"
                break
    scene.view_settings.view_transform = "AgX"
    scene.view_settings.look = "AgX - Medium High Contrast"
    scene.view_settings.exposure = look["exposure"] + (args.exposure or 0.0)
    scene.render.image_settings.file_format = "PNG"


def main():
    args = parse_arguments()
    look = dict(LOOKS[args.look])
    meshes, rooms, shell = import_model(args.input)
    drop_coincident_faces(meshes)
    low, high = bounds(meshes)
    prepare_materials(meshes, args)
    configure_render(args, look)
    eye, target = add_camera(args, corner_points(shell))

    view = eye - target
    beside_camera = (math.degrees(math.atan2(view.x, view.y)) + 40) % 360
    azimuth = args.sun_azimuth if args.sun_azimuth is not None else beside_camera
    elevation = args.sun_elevation if args.sun_elevation is not None else look["elevation"]

    add_world(args, look, azimuth, elevation or 0.0)
    add_sun(look, azimuth, elevation)
    add_ground(args.ground, max(low.z, 0.0) - 0.004)
    add_room_lamps(rooms, args.lamps if args.lamps is not None else look["lamps"])
    add_haze(args.haze, low, high)
    add_particles(args.particles, eye, target)

    bpy.context.scene.render.filepath = os.path.abspath(args.out)
    bpy.ops.render.render(write_still=True)
    print(
        "PHOTO "
        + json.dumps(
            {
                "out": bpy.context.scene.render.filepath,
                "camera": from_blender(eye),
                "target": from_blender(target),
                "fov": args.fov,
                "look": args.look,
                "sunAzimuth": round(azimuth, 1),
                "sunElevation": elevation,
                "device": bpy.context.scene.cycles.device,
            }
        ),
        flush=True,
    )


if __name__ == "__main__":
    main()
