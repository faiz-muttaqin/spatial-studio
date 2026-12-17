# STEP -> GLB with FreeCAD 1.0 headless. Inputs come from the environment because
# freecadcmd treats positional arguments as documents to open:
#   STEP_IN=in.step GLB_OUT=out.glb freecadcmd freecad_step.py
import json
import math
import os
import time

import FreeCAD
import Import
import MeshPart

source, output = os.environ["STEP_IN"], os.environ["GLB_OUT"]
start = time.perf_counter()
document = FreeCAD.newDocument("bench")
Import.insert(source, document.Name)
document.recompute()
parsed = time.perf_counter()
roots = [o for o in document.Objects if not o.InList]
for obj in document.Objects:
    shape = getattr(obj, "Shape", None)
    if shape is not None and not shape.isNull():
        MeshPart.meshFromShape(Shape=shape, LinearDeflection=0.1, AngularDeflection=math.radians(20), Relative=False)
meshed = time.perf_counter()
Import.export(roots, output)
done = time.perf_counter()
print(json.dumps({
    "objects": len(document.Objects),
    "labels": sorted({o.Label for o in document.Objects})[:12],
    "read_s": round(parsed - start, 4),
    "tessellate_s": round(meshed - parsed, 4),
    "export_s": round(done - meshed, 4),
    "output_bytes": os.path.getsize(output) if os.path.exists(output) else 0,
}))
