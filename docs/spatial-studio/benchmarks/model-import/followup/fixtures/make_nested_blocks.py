"""A DXF with two levels of block nesting: Table -> 4x Leg instance, Leg -> a 3DFACE box.
Independent, closed-form ground truth: table top 800x500x20mm at z=720, 4 legs 40x40x700mm at
known corner offsets. No ACIS; pure DXF BLOCK/INSERT structure, so this is low-risk to author
by hand and to verify.
"""
import ezdxf

doc = ezdxf.new("R2018", setup=False)
msp = doc.modelspace()
doc.header["$INSUNITS"] = 4  # millimetres


def box_3dfaces(block, lx, ly, lz, hx, hy, hz):
    # 6 axis-aligned faces of a box from (lx,ly,lz) to (hx,hy,hz), as 3DFACE entities.
    corners = {
        "000": (lx, ly, lz), "100": (hx, ly, lz), "110": (hx, hy, lz), "010": (lx, hy, lz),
        "001": (lx, ly, hz), "101": (hx, ly, hz), "111": (hx, hy, hz), "011": (lx, hy, hz),
    }
    faces = [
        ("000", "100", "110", "010"), ("001", "011", "111", "101"),
        ("000", "010", "011", "001"), ("100", "101", "111", "110"),
        ("000", "001", "101", "100"), ("010", "110", "111", "011"),
    ]
    for face in faces:
        block.add_3dface([corners[c] for c in face])


leg = doc.blocks.new("Leg")
box_3dfaces(leg, -20, -20, 0, 20, 20, 700)

table = doc.blocks.new("Table")
box_3dfaces(table, -400, -250, 700, 400, 250, 720)
for x in (-360, 360):
    for y in (-210, 210):
        table.add_blockref("Leg", (x, y, 0))

msp.add_blockref("Table", (1000, 2000, 0))

doc.saveas("/out/nested-blocks.dxf")
print("wrote /out/nested-blocks.dxf")
