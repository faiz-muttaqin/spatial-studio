import bpy, math, json
from mathutils import Vector
s=bpy.context.scene
s.render.engine='CYCLES';s.cycles.samples=8;s.cycles.use_denoising=False
s.render.resolution_x=192;s.render.resolution_y=192;s.render.resolution_percentage=100
s.render.image_settings.file_format='PNG';s.render.film_transparent=False
s.view_settings.view_transform='Standard'
world=bpy.data.worlds.new('BenchmarkWorld');world.use_nodes=True
world.node_tree.nodes['Background'].inputs['Color'].default_value=(0.8,0.8,0.8,1)
world.node_tree.nodes['Background'].inputs['Strength'].default_value=.7;s.world=world
bpy.ops.object.camera_add(location=(2,-3,2));cam=bpy.context.object;cam.rotation_euler=(Vector((0,0,.5))-cam.location).to_track_quat('-Z','Y').to_euler();cam.data.type='ORTHO';cam.data.ortho_scale=1.8;s.camera=cam
bpy.ops.object.light_add(type='AREA',location=(1,-2,3));bpy.context.object.data.energy=400;bpy.context.object.data.shape='DISK';bpy.context.object.data.size=4

def render(path):
 s.render.filepath=path;bpy.ops.render.render(write_still=True)
 im=bpy.data.images.load(path,check_existing=False);px=list(im.pixels);bpy.data.images.remove(im);return px
source=render('/work/source-render.png')
for o in list(bpy.data.objects):
 if o.type=='MESH':bpy.data.objects.remove(o,do_unlink=True)
bpy.ops.import_scene.gltf(filepath='/work/textured-modifier.glb')
other=render('/work/glb-render.png')
d=[abs(a-b) for i,(a,b) in enumerate(zip(source,other)) if i%4 != 3]
print('IMAGE_COMPARISON',json.dumps({'mean_absolute_linear_rgb':sum(d)/len(d),'max':max(d),'pixels':len(d)//3}))
