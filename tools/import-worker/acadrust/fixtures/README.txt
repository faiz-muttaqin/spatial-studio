Fixtures for the acadrust route of the model import worker

Every file here was made for this repository on 2026-12-17 and is under its licence (MIT). None
comes from a third-party drawing.

box-and-mesh.dxf (1,451 bytes)
  A DXF (text, AC1024 / R2010) written by hand: a HEADER section ($ACADVER AC1024, $INSUNITS 4 =
  millimetres, $HANDSEED 30) and an ENTITIES section, nothing else.
  - Six 3DFACE entities (handles 20 to 25, layer "Box", colour 3) forming the six sides of a closed
    box from (0, 0, 0) to (400, 300, 200) mm, each a quadrilateral, corners counter-clockwise seen
    from outside.
  - One MESH entity (AcDbSubDMesh, handle 26, layer "Mesh", colour 5, subdivision level 0): a square
    pyramid with a 200 x 200 mm base from (600, 50, 0) to (800, 250, 0) and its apex at
    (700, 150, 150). Five vertices, five faces (the quadrilateral base and four triangles), eight
    edges, no creases.
  Expected through the route at 0.01 mm: 7 parts (one node per top-level entity), 18 triangles
  (12 for the box, 6 for the pyramid), 9 nodes counting the root and the scene, 7 primitives,
  2 materials, metres Y up with bounds 0.8 x 0.2 x 0.3 m.

box-and-mesh.dwg (8,610 bytes)
  box-and-mesh.dxf written as a DWG (AC1024) by acadrust's own DWG writer, with
  ../examples/dxf-to-dwg.rs at the pinned acadrust revision:
    cargo run --release --locked --example dxf-to-dwg -- fixtures/box-and-mesh.dxf fixtures/box-and-mesh.dwg
  It exercises the route's DWG reader. It was not opened in AutoCAD or any other DWG reader, so it
  shows that acadrust reads what acadrust writes, not that it reads every AutoCAD file.

box-and-mesh.glb (9,428 bytes)
  What acadrust-import wrote for box-and-mesh.dxf with the master budget at 0.01 mm (the
  preserve-detail profile's master), built from this folder's Cargo.lock. Committed so that
  acadrust-adapter.test.ts can admit the real CLI's output with core's check without Docker. Five
  runs and the DWG all gave the same bytes (SHA-256 18e5c937...47f6), which the contract still does
  not promise (report.repeatability stays "unverified").

coverage.dxf (1,320 bytes)
  A DXF (text, AC1015 / R2000, $INSUNITS 1 = inches) written by hand to exercise the coverage
  ledger. BLOCKS: LEG (one vertical 3DFACE, 2 x 28 in), TABLE (a 40 x 20 in 3DFACE top at 28 in
  and two INSERTs of LEG inside the block) and TITLE (a LINE and a TEXT). ENTITIES: an INSERT of
  TABLE, an INSERT of TITLE, a LINE, a TEXT, a 2D SOLID and a loose 3DFACE (a 10 x 10 in tile).
  Expected through the route: 2 parts (the table insert, with its nested legs, as one node, and the
  tile), 8 triangles, units inches; coverage: the table insert and the 3DFACE in the output, the
  title insert, the line and the text expected non-visual, the 2D solid reported dropped (an unlit
  fill).

plan-2d.dxf (5,010 bytes)
  A DXF (text, AC1015 / R2000, $INSUNITS 5 = centimetres) written by hand for acadrust-extract: a
  synthetic 8 x 6 m flat, drawn as a 2D plan with no 3D entity. TABLES: layers 0, WALL, DOOR,
  WINDOW, ROOM, DIM, FURN (frozen), GRID (off) and UNUSED (no entity). BLOCKS: DOOR (a 90 cm leaf
  line and its swing arc, on layer 0), WIN (a closed frame polyline and a glass line) and ROOMTAG
  (a circle and a NAME attribute definition). ENTITIES:
  - WALL: the outside walls as an outer and an inner closed LWPOLYLINE (20 cm apart); a 10 cm
    partition at x = 400 cm as six LINEs, with a 90 cm door gap from y = 250 to 340 cm; a round
    column as a closed LWPOLYLINE of two half-circle bulges (centre 600, 300, radius 15); and an
    ARC stored mirrored (extrusion 0, 0, -1), on the plan centre 700, 100, from 90 to 180 degrees.
  - DOOR: two INSERTs of DOOR, one turned 90 degrees in the partition gap, one mirrored (x scale
    -1) at the entrance. WINDOW: two INSERTs of WIN, one turned 180 degrees.
  - ROOM: a centred TEXT "Living", a two-line MTEXT "Bedroom" / "En-suite" and an INSERT of
    ROOMTAG with the attribute NAME = "Kitchen".
  - DIM: a linear DIMENSION of the 800 cm width.
  - FURN: a CIRCLE and a 2D SOLID. GRID: one LINE. Paper space (Layout1): a TEXT "Sheet A1".
  It was written with a short script and read back with acadrust-extract; tests/extract.rs holds
  what each option prints for it. Through the import worker it ends converter_output_invalid, as
  a drawing with no 3D faces does.
