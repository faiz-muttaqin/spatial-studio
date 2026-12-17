"""Generate the follow-up .blend fixtures. Every fixture has a known answer.

    blender -b --factory-startup -Y --python-exit-code 1 --python make_blend_fixtures.py -- <out-dir>
"""

import sys

import bpy

OUT = sys.argv[sys.argv.index("--") + 1]


def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def box(name, size, location=(0, 0, 0)):
    bpy.ops.mesh.primitive_cube_add(size=1, location=location)
    obj = bpy.context.object
    obj.name = name
    for vertex in obj.data.vertices:
        vertex.co.x *= size[0]
        vertex.co.y *= size[1]
        vertex.co.z *= size[2]
    return obj


def material(name, color):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Base Color"].default_value = (*color, 1)
    return mat, bsdf


def save(name):
    bpy.ops.wm.save_as_mainfile(filepath=f"{OUT}/{name}.blend", compress=False)


# The same physical 0.4 x 0.3 x 1.0 m box authored in four unit scales.
for name, scale_length, system in [
    ("unit-m", 1.0, "METRIC"),
    ("unit-cm", 0.01, "METRIC"),
    ("unit-mm", 0.001, "METRIC"),
    ("unit-inch", 0.0254, "IMPERIAL"),
]:
    reset()
    bpy.context.scene.unit_settings.system = system
    bpy.context.scene.unit_settings.scale_length = scale_length
    box("Box", [v / scale_length for v in (0.4, 0.3, 1.0)])
    save(name)

# Centimetre scene with a parented, offset, animated child: a unit fix must scale
# translations and keyframes too, and must not scale the child twice.
reset()
bpy.context.scene.unit_settings.scale_length = 0.01
base = box("Base", (40, 30, 100), (0, 0, 50))
lid = box("Lid", (40, 30, 2), (0, 0, 52))
lid.parent = base
for frame, z in [(1, 52), (25, 82)]:
    lid.location.z = z
    lid.keyframe_insert("location", index=2, frame=frame)
save("unit-cm-animated")

# Modifier stack with a known evaluated triangle count: array of 5 cubes = 60 triangles.
reset()
obj = box("Array", (0.1, 0.1, 0.1))
mod = obj.modifiers.new("Array", "ARRAY")
mod.count = 5
mod.relative_offset_displace = (2, 0, 0)
save("modifier-array")

# Shape key plus subdivision: export_apply cannot keep both.
reset()
obj = box("Morph", (0.4, 0.4, 0.4))
obj.shape_key_add(name="Basis")
key = obj.shape_key_add(name="Tall")
for point in key.data:
    if point.co.z > 0:
        point.co.z += 0.3
mod = obj.modifiers.new("Subdivision", "SUBSURF")
mod.levels = mod.render_levels = 2
save("shapekey-subsurf")

# Geometry Nodes instances: 6 x 4 cubes instanced on a grid = 24 instances, 288 triangles.
reset()
obj = box("Scatter", (1, 1, 1))
tree = bpy.data.node_groups.new("GridInstances", "GeometryNodeTree")
tree.interface.new_socket("Geometry", in_out="INPUT", socket_type="NodeSocketGeometry")
tree.interface.new_socket("Geometry", in_out="OUTPUT", socket_type="NodeSocketGeometry")
out = tree.nodes.new("NodeGroupOutput")
grid = tree.nodes.new("GeometryNodeMeshGrid")
grid.inputs["Vertices X"].default_value = 6
grid.inputs["Vertices Y"].default_value = 4
grid.inputs["Size X"].default_value = 2.5
grid.inputs["Size Y"].default_value = 1.5
cube = tree.nodes.new("GeometryNodeMeshCube")
cube.inputs["Size"].default_value = (0.2, 0.2, 0.2)
inst = tree.nodes.new("GeometryNodeInstanceOnPoints")
tree.links.new(grid.outputs["Mesh"], inst.inputs["Points"])
tree.links.new(cube.outputs["Mesh"], inst.inputs["Instance"])
tree.links.new(inst.outputs["Instances"], out.inputs["Geometry"])
mod = obj.modifiers.new("GeometryNodes", "NODES")
mod.node_group = tree
save("geonodes-instances")

reset()
obj = box("GeoNodesRealized", (1, 1, 1))
realized = tree = bpy.data.node_groups.new("GridRealized", "GeometryNodeTree")
tree.interface.new_socket("Geometry", in_out="INPUT", socket_type="NodeSocketGeometry")
tree.interface.new_socket("Geometry", in_out="OUTPUT", socket_type="NodeSocketGeometry")
out = tree.nodes.new("NodeGroupOutput")
grid = tree.nodes.new("GeometryNodeMeshGrid")
grid.inputs["Vertices X"].default_value = 6
grid.inputs["Vertices Y"].default_value = 4
grid.inputs["Size X"].default_value = 2.5
grid.inputs["Size Y"].default_value = 1.5
cube = tree.nodes.new("GeometryNodeMeshCube")
cube.inputs["Size"].default_value = (0.2, 0.2, 0.2)
inst = tree.nodes.new("GeometryNodeInstanceOnPoints")
real = tree.nodes.new("GeometryNodeRealizeInstances")
tree.links.new(grid.outputs["Mesh"], inst.inputs["Points"])
tree.links.new(cube.outputs["Mesh"], inst.inputs["Instance"])
tree.links.new(inst.outputs["Instances"], real.inputs["Geometry"])
tree.links.new(real.outputs["Geometry"], out.inputs["Geometry"])
mod = obj.modifiers.new("GeometryNodes", "NODES")
mod.node_group = tree
save("geonodes-realized")

# Glass, alpha blend and metal on three named boxes.
reset()
glass, bsdf = material("Glass", (0.8, 0.9, 1.0))
bsdf.inputs["Transmission Weight"].default_value = 1.0
bsdf.inputs["Roughness"].default_value = 0.05
bsdf.inputs["IOR"].default_value = 1.45
alpha, bsdf = material("HalfAlpha", (0.9, 0.2, 0.2))
bsdf.inputs["Alpha"].default_value = 0.5
alpha.surface_render_method = "BLENDED"
metal, bsdf = material("Brass", (0.8, 0.6, 0.2))
bsdf.inputs["Metallic"].default_value = 1.0
bsdf.inputs["Roughness"].default_value = 0.3
for index, mat in enumerate([glass, alpha, metal]):
    box(mat.name + "Box", (0.3, 0.3, 0.3), (index * 0.5, 0, 0.15)).data.materials.append(mat)
save("pbr-glass-alpha")

# A texture referenced by path that does not exist.
reset()
mat, bsdf = material("MissingWood", (1, 1, 1))
image = bpy.data.images.new("wood", 4, 4)
image.source = "FILE"
image.filepath = "//textures/does-not-exist.png"
node = mat.node_tree.nodes.new("ShaderNodeTexImage")
node.image = image
mat.node_tree.links.new(node.outputs["Color"], bsdf.inputs["Base Color"])
box("MissingTexture", (0.4, 0.4, 0.4)).data.materials.append(mat)
save("texture-missing")

# Linked library: one object linked from a second file.
reset()
part = box("LinkedPart", (0.2, 0.2, 0.6))
part.use_fake_user = True
save("linked-library")
reset()
with bpy.data.libraries.load(f"{OUT}/linked-library.blend", link=True, relative=True) as (src, dst):
    dst.objects = ["LinkedPart"]
bpy.context.scene.collection.objects.link(dst.objects[0])
box("LocalPart", (0.2, 0.2, 0.2), (0.5, 0, 0.1))
bpy.ops.wm.save_as_mainfile(filepath=f"{OUT}/linked-main.blend", compress=False, relative_remap=True)

# Cabinet: hinged door (origin on the hinge line), drawer, named hierarchy,
# one material per part and two clips.
reset()
wood, _ = material("Oak", (0.55, 0.38, 0.2))
paint, _ = material("Blue", (0.1, 0.25, 0.7))
red, _ = material("Red", (0.75, 0.1, 0.08))
root = bpy.data.objects.new("Cabinet", None)
bpy.context.scene.collection.objects.link(root)
carcass = box("Carcass", (0.6, 0.4, 0.7), (0, 0, 0.35))
carcass.data.materials.append(wood)
carcass.parent = root
door = box("Door", (0.58, 0.018, 0.4))
for vertex in door.data.vertices:
    vertex.co.x += 0.29
door.location = (-0.29, -0.21, 0.25)
door.data.materials.append(paint)
door.parent = root
drawer = box("Drawer", (0.58, 0.018, 0.18), (0, -0.21, 0.6))
drawer.data.materials.append(red)
drawer.parent = root


def clip(obj, name, path, index, values):
    obj.animation_data_create()
    for frame, value in values:
        getattr(obj, path)[index] = value
        obj.keyframe_insert(path, index=index, frame=frame)
    action = obj.animation_data.action
    action.name = name
    track = obj.animation_data.nla_tracks.new()
    track.name = name
    track.strips.new(name, int(values[0][0]), action)
    obj.animation_data.action = None
    getattr(obj, path)[index] = values[0][1]


door.rotation_mode = "XYZ"
clip(door, "door_open", "rotation_euler", 2, [(1, 0.0), (25, -1.5707963)])
clip(drawer, "drawer_open", "location", 1, [(1, -0.21), (25, -0.51)])
bpy.context.scene.frame_set(1)
save("cabinet-moving")

# Dense mesh: about one million triangles with smooth shading.
reset()
bpy.ops.mesh.primitive_uv_sphere_add(segments=1024, ring_count=512, radius=0.5)
bpy.ops.object.shade_smooth()
bpy.context.object.name = "DenseSphere"
save("dense-1m")

# Large packed texture: 4096 x 4096 RGBA with non-trivial content.
reset()
import numpy as np

size = 4096
image = bpy.data.images.new("Big", size, size, alpha=True)
y, x = np.mgrid[0:size, 0:size].astype(np.float32) / size
rng = np.random.default_rng(3)
noise = rng.random((size, size), dtype=np.float32) * 0.08
rgba = np.stack(
    [0.5 + 0.4 * np.sin(x * 60) + noise, 0.5 + 0.4 * np.cos(y * 47) + noise, 0.4 + noise, np.ones_like(x)], axis=-1
)
image.pixels.foreach_set(rgba.clip(0, 1).ravel())
image.file_format = "PNG"
image.pack()
mat, bsdf = material("BigTexture", (1, 1, 1))
node = mat.node_tree.nodes.new("ShaderNodeTexImage")
node.image = image
mat.node_tree.links.new(node.outputs["Color"], bsdf.inputs["Base Color"])
box("Panel", (1, 0.02, 1), (0, 0, 0.5)).data.materials.append(mat)
save("texture-4k")
