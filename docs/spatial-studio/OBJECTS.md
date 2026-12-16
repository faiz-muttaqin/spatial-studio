# Workspace items tracker

Build the collection inside Spatial Studio. A person and an agent should be able to find the same item, see its real size, put it in two projects and move each copy independently. Keep the existing item node, editor tools, scene history and MCP placement rules.

| Stage | Deliverable | Acceptance |
| --- | --- | --- |
| 1. Shared library | Implemented. Upload a self-contained GLB or a solid STL under Items. Preview it and choose its size. Save a compiled object from MCP. | An already connected MCP client can search and place a new entry. An uploaded thumbnail is visible through MCP. Reopening the browser shows the item and its saved placement. Removing a listing keeps existing scenes readable. |
| 2. Editable objects | Reuse procedural recipes and script parameters for small household items. Start with a box, shelf and lamp. Add categories and versioned edits. | Change one instance, undo, reload and verify that another instance retains its size and finish. |
| 3. Moving parts | Use existing clips and mechanism controls for a drawer and hinged lid. | Operate both in walkthrough on desktop and touch. Check that moving the whole item still works. |
| 4. Carry and clearance | Preview grab, rotate and carry in temporary viewer state. Test the swept path through a doorway and a turn before evaluating dynamic physics. | No duplicate collider, reset restores the original pose, and only an explicit commit changes the design in one undo step. Report untested paths as unknown. |
| 5. More sources | Evaluate CAD assemblies, richer material imports and curated licensed packs. | Record source, revision, license, scale, pivot and device performance for each pack before distribution. |

The [Blender and CAD import evaluation](MODEL-IMPORT-RESEARCH.md) records conversion trials. The [import and review flow](MODEL-IMPORT-FLOW.md) tracks source preservation, comparisons and optional simplified variants.

## Try the shared library

Run `bun run verify:workspace-items` for the focused local gate. It stops at the first failure and checks formatting, localization, MCP behavior, the MCP build and editor types. CI remains the full gate.

1. Open an editable project and choose **Items → Workspace → Upload GLB or STL**. Workspace items are shared across projects on this installation. Only upload models you can share with everyone who uses this workspace.
2. Check the preview, rename the item and set its width in centimetres. The editor preserves proportions and centres the base. Choose **Add to library**, then click the row and place it with the usual item tool. Use the editor's move, rotate, scale and undo controls.
3. Open another project or another MCP session on the same database. Search by name or refresh the panel. Removing a listing hides it across the workspace. Copies already in projects keep their model and placement.

### Files from other tools

- [Blender](https://docs.blender.org/manual/en/latest/addons/scene_gltf2.html) can export glTF Binary. Use a self-contained GLB 2.0 with embedded geometry and images. Use uncompressed meshes and JPEG, PNG or WebP textures for this first version.
- For [AutoCAD solids](https://help.autodesk.com/view/ACD/2025/ENU/?guid=GUID-250152B2-7CA2-4F22-8A47-7F74FEBF6FAD), export STL. Spatial Studio assumes Z up, converts the triangle mesh to GLB locally and assigns a neutral finish. Confirm the STL units (mm by default, cm, m or inches). CAD constraints, original materials and layers are lost.
- Each file and the converted GLB must fit within 16 MiB. Direct DWG and .blend loading, live links, moving parts and rigid-body simulation are outside the first stage.

### MCP workflow

- Use `search_assets` with `{"queries":[{"query":"workspace"}]}`. Narrow by name if truncated. `view_assets` accepts up to six IDs and returns dimensions in metres, available material slots and upload pictures.
- Record the usual `design_brief` for furnishing with source `catalog` (quote the person's words that ask for their uploads or library items); under source `open` the catalog only places equipment and plants, so uploads are refused. Pass the asset ID to `place_items`, for example `{"items":[{"assetId":"<id>","x":0.1,"z":0,"targetNodeId":"<table node id>"}]}`. Inspect the result for each item and run `verify_scene`.
- `move_node` currently refuses an item resting on another item. Move its host, or delete and place the child again. Support for moving a child across a surface and checking its boundaries remains to be implemented.
- On a host with script compilation, build a floor object with `add_object`. Use `save_workspace_item` with `{"nodeId":"<returned node id>","name":"Display table"}` to list its base model. The saved copy is static, uses the compiled dimensions and a generic icon, and omits placement, children, script and scene paint. Use the returned `assetId` in other projects.
- The standalone editor and MCP must share the database path, its `.items` directory of listings and its `.artifacts` directory of immutable bytes. Keep all three together when moving data. Unlisting is separate from reclaiming disk space.

### Known gaps in stage 1 (review of #32)

- GLB checks are structural: a file with a broken accessor, a node cycle or an unknown required extension passes the server check and only fails when an editor loads it. The editor's own import parses it first; a direct upload or `save_workspace_item` does not. Next: parse the JSON chunk fully on the server and refuse unknown `extensionsRequired`.
- The size and offset an upload claims are not compared with the model's own bounds (the POSITION accessors' `min` and `max`), so a wrong claim misleads fit checks in `place_items`. Next: derive or check them on the server.
- No cap on concurrent uploads or on the library's total size, and unlisting does not reclaim disk.
- Tests still missing: the upload route (401, 413, 400), STL conversion with units and Z up, and a scene that places an item which is later unlisted.
- Fixed before merge: one unreadable or foreign file in `.items` no longer breaks every search; `save_workspace_item` takes its size from the compiled bounds, not the editable node; the new tool is in the annotation policy and its test.

### Reference test

In a disposable project, build a 160 × 72 × 59 cm table. Upload [Avocado](https://github.com/KhronosGroup/glTF-Sample-Assets/tree/6927e3f720516e33929f0361d564a2c075f4b3d2/Models/Avocado) at 9 cm and [BoomBox](https://github.com/KhronosGroup/glTF-Sample-Assets/tree/6927e3f720516e33929f0361d564a2c075f4b3d2/Models/BoomBox) at 40 cm from the Khronos sample collection. Both are [CC0-1.0](https://github.com/KhronosGroup/glTF-Sample-Assets/blob/6927e3f720516e33929f0361d564a2c075f4b3d2/REUSE.toml). Add a locally generated Z-up STL pot 148 mm wide. Use the already connected agent to find the three uploads, check their previews and place them on the tabletop. Expect four scene items, three children resting on the table and no reported issues. Verify the result visually after reopening. The samples are separate from the source distribution.
