"""Two targeted Blender gap-closing fixtures:
  1. A two-level linked-library chain: main -> mid (linked) -> leaf (linked by mid).
  2. A scene with one object hidden from render (hide_render=True) and one hidden from the
     viewport only (hide_viewport=True), to see what the default glTF exporter does with each.

    blender -b --factory-startup -Y --python-exit-code 1 --python blender_gap_fixtures.py -- <out-dir>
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
    for v in obj.data.vertices:
        v.co.x *= size[0]
        v.co.y *= size[1]
        v.co.z *= size[2]
    return obj


# --- leaf.blend: one small part ---
reset()
leaf = box("LeafPart", (0.1, 0.1, 0.1))
leaf.use_fake_user = True
bpy.ops.wm.save_as_mainfile(filepath=f"{OUT}/leaf.blend", compress=False)

# --- mid.blend: links LeafPart from leaf.blend, adds its own part, both fake-user'd ---
reset()
with bpy.data.libraries.load(f"{OUT}/leaf.blend", link=True, relative=True) as (src, dst):
    dst.objects = ["LeafPart"]
bpy.context.scene.collection.objects.link(dst.objects[0])
mid_part = box("MidPart", (0.2, 0.2, 0.2), (0.3, 0, 0))
mid_part.use_fake_user = True
dst.objects[0].use_fake_user = True
# Group both under an empty so main.blend can link one object that pulls in the linked leaf too.
group = bpy.data.objects.new("MidGroup", None)
bpy.context.scene.collection.objects.link(group)
mid_part.parent = group
dst.objects[0].parent = group
group.use_fake_user = True
bpy.ops.wm.save_as_mainfile(filepath=f"{OUT}/mid.blend", compress=False)

# --- main.blend: links MidGroup from mid.blend (a chain: main -> mid -> leaf) ---
reset()
with bpy.data.libraries.load(f"{OUT}/mid.blend", link=True, relative=True) as (src, dst):
    dst.objects = ["MidGroup", "MidPart", "LeafPart"]
for obj in dst.objects:
    if obj is not None:
        bpy.context.scene.collection.objects.link(obj)
box("LocalPart", (0.15, 0.15, 0.15), (-0.3, 0, 0))
bpy.ops.wm.save_as_mainfile(filepath=f"{OUT}/chain-main.blend", compress=False, relative_remap=True)

# --- visibility.blend: one normal, one hide_render, one hide_viewport object ---
reset()
box("VisibleBox", (0.3, 0.3, 0.3), (0, 0, 0.15))
hidden_render = box("HiddenRenderBox", (0.3, 0.3, 0.3), (0.5, 0, 0.15))
hidden_render.hide_render = True
hidden_viewport = box("HiddenViewportBox", (0.3, 0.3, 0.3), (-0.5, 0, 0.15))
hidden_viewport.hide_viewport = True
bpy.ops.wm.save_as_mainfile(filepath=f"{OUT}/visibility.blend", compress=False)
