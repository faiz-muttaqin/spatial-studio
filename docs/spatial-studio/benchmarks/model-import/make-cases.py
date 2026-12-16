import bpy,math
from mathutils import Vector

def reset():
 bpy.ops.object.select_all(action='SELECT'); bpy.ops.object.delete(use_global=False)
 for mesh in list(bpy.data.meshes):
  if mesh.users==0: bpy.data.meshes.remove(mesh)

def cube(name, xyz, scale, material=None):
 bpy.ops.mesh.primitive_cube_add(size=1,location=xyz)
 obj=bpy.context.object; obj.name=name; obj.scale=scale
 if material: obj.data.materials.append(material)
 return obj

def save(name):
 bpy.ops.wm.save_as_mainfile(filepath='/work/'+name+'.blend',compress=False)

reset()
red=bpy.data.materials.new('PrincipledRed');red.use_nodes=True
red.node_tree.nodes.get('Principled BSDF').inputs['Base Color'].default_value=(.8,.08,.05,1)
cube('SmallBox',(0,0,.5),(.4,.3,1),red);save('small')
reset()
mat=bpy.data.materials.new('PackedChecker');mat.use_nodes=True
im=bpy.data.images.new('Checker',128,128,alpha=True)
pixels=[]
for y in range(128):
 for x in range(128):
  v=0.85 if ((x//16+y//16)%2)==0 else 0.1
  pixels.extend([v,.25,1-v,1])
im.pixels[:]=pixels;im.pack()
tex=mat.node_tree.nodes.new('ShaderNodeTexImage');tex.image=im
mat.node_tree.links.new(tex.outputs['Color'],mat.node_tree.nodes.get('Principled BSDF').inputs['Base Color'])
ob=cube('BevelTextured',(0,0,.5),(.4,.3,1),mat)
bev=ob.modifiers.new('Bevel','BEVEL');bev.width=.08;bev.segments=3
save('textured-modifier')
reset()
for i in range(400):
 cube('Box%03d'%i,((i%20)*.6,(i//20)*.5,.5),(.4,.3,1),red)
save('many-objects')
