# Interior realism: showcase test and development opportunities

The goal is an interior design that feels real before anything is built, made by an AI agent through MCP and checked by a person. This page records one end-to-end test on the deployed fork and what it showed, then lists what to build next. The opportunities are proposals, not commitments; none is implemented by this page.

For the subsequent 2026-12-22 source audit, detailed rendering techniques, agent visual-critique workflow and staged development/benchmark plan, see [VISUAL_REALISM.md](VISUAL_REALISM.md). The test below is historical evidence, not a complete inventory of current upstream renderer and plugin capabilities.

## The test (2026-12-01)

An agent built one room on `https://spatial-studio.faizmuttaqin.com/mcp` with the shipped `pascal-3d` skill workflow: `design_brief`, one `author_scene` payload, `verify_scene`, then a visual check in the editor.

- Brief: a tropical-modern open-plan living and dining room for a warm climate, 7.2 × 5.0 m on centrelines, 2.85 m ceiling.
- Architecture: four walls with skirting, a teak batten feature wall built as a wall face finish (`faceRight`), a 3.6 m four-leaf sliding glass door, a 2.0 m fixed dining window with a transom, a hinged door to the hall, and a library oak floor.
- Furnishing: 29 authored three.js pieces, written by the agent: a linen sofa with cushions and a throw, two rattan lounge chairs, a travertine coffee table, a rattan side table, a fluted walnut media console, a television, open shelving styled with books, ceramics and a trailing plant, an oak dining table with six wishbone chairs, three rattan pendants, a cane sideboard with a table lamp and a vase of branches, an abstract canvas, a wool rug, three curtain stacks, a monstera and a bird of paradise.
- Lighting: three lights in the pendants, one each in the floor and table lamps, and six ceiling spots (three washing the batten wall, two on the shelving, one general).
- Result: the conversion ran in about 9 s and compiled 36 items (about 171,000 triangles). The first run had one defect and six layout issues, all caught by the gate report and `verify_scene`: the batten finish on the outer face of the wall, a plant in the sliding door's clear zone, four overlapping furniture footprints and one pair closer than 8 cm. One revision with `replace: true` made the report green: no defects, every check passed, and no `verify_scene` issues.

## What already reads as real

- Sun light with soft shadows: a vase and a plant cast believable shadows on the rug, and sun patches fall on the floor through the glazing.
- Detail at furniture scale: fluted console doors, cane webbing, woven chair seats, wishbone backs and rattan pendant ribs all hold up close.
- Styling: shelves of books of varied height, colour and lean, stacks, ceramics and a trailing plant look lived in rather than staged.
- Seen from the garden at eye height, the room through the glass looks like a real house.

## What breaks the illusion

Ranked by how much each one limits an agent from producing, and a person from trusting, a realistic room.

| # | Finding | Effect | Where |
|---|---|---|---|
| 1 | Fixed in code (2026-12-17, not yet live on the VM): `view_scene` answered `view_unavailable` because the fork's MCP binary wired no `SceneViewHost`. It now draws with a headless Chromium when `PASCAL_VIEW_CHROMIUM` is set; the VM needs a Chromium in the MCP image first ([DEPLOYMENT.md](DEPLOYMENT.md#pictures-for-view_scene-headless-chromium)). | The agent could not see its own work. It could measure but not judge whether a room looked real, so a person had to sign in and look. | `packages/mcp/src/bin/pascal-mcp.ts`, `packages/scene-view` |
| 2 | Fixed (2026-12-01): every HTTP session shared one scene: each session's `SceneBridge` was created without a runtime, so all of them used the process-wide `liveSceneRuntime`. | One session's open scene leaks into another's work. In the test, a new project created by `create_project` held a scan node from a scene another session had loaded. Two agents at once would overwrite each other. | `packages/mcp/src/bin/pascal-mcp.ts`, `packages/mcp/src/bridge/scene-bridge.ts` |
| 3 | Custom pieces need `PASCAL_SERVER_SCRIPT_COMPILE=1`, which was off. With it off, `add_object` and every `code` in `author_scene` are refused. | Without it the agent is limited to the built-in catalogue of 13 items (no rug, lamp, plant, curtain or art). Now on, with the trade-off recorded in [DEPLOYMENT.md](DEPLOYMENT.md#remote-mcp-through-nginx). | VM `/etc/spatial-studio/mcp.env` |
| 4 | The library oak floor's texture is laid at too small a scale, so planks read as thin parquet strips. A room's `floor` in `author_scene` takes a material but no repeat or plank size. Two routes exist today: a `floorCode` module that lays planks (no textures), or a `paint` call after authoring with a scene material whose texture has a repeat (`packages/core/src/agent-tools/paint.ts`). The gap is that `author_scene`'s `floor` cannot say it in one step. | The floor is the largest surface in view; a wrong scale is noticed at once. | `author_scene` room `floor` |
| 5 | `author_scene` items keep exact flat colours for their slots and cannot take a textured library material. `add_object` matches a slot colour to the nearest library finish by default (`exact: true` opts out), but still cannot name one. | Travertine, linen, rattan and walnut read as smooth plastic in the same colour. | `author_scene` item slots |
| 6 | The material library has no travertine, limewash, rattan or cane, teak, bouclé or terracotta. | The finishes a tropical interior is made of are missing. | `search_materials` |
| 7 | At night the room is lit evenly warm: no pool of light under the pendants or on the table, no shadow from a lamp, and the spots aimed at the shelves leave no visible pool. | Lighting design, which most changes how a room feels, cannot be judged. | viewer lighting |
| 8 | A material that is transparent, or whose name contains glass, glazing, glazed or transparent, becomes Pascal's glass (`packages/core/src/procedural-items/library-colors.ts`). | Open-weave rattan, sheer curtains and paper shades cannot be drawn; the pendants are solid domes. | `author_scene` item materials |
| 9 | The sky panel gives a sunset at 4:35 PM in December: the site has no location, so the sun path is a default, not the tropics. | Daylight and shadow direction are wrong for the place the room is for. | site location |
| 10 | Interface friction for agents: `design_brief` treats an open `form` as a whole building and needs the form and facade bounded by the word naming one room; `save_scene` requires `name` although its description says it is optional; the walkthrough starts outside and an agent cannot set where it starts. | Each costs a failed call or a manual step. | `design_brief`, `save_scene`, walkthrough spawn |
| 11 | In the Low walls view, the batten face finish shows as a dark dithered panel over the room. | Minor; it hides part of the view. | viewer wall cutaway |

## Development opportunities

### Now: small changes with a large effect

1. **Isolate each HTTP session's scene** (finding 2). Done: each session now runs on its own detached scene (`packages/mcp/src/bridge/session-scene.ts`), sessions idle for an hour are closed, and an ended session's id answers 404 so the client starts a new one.
2. **Texture scale on floors and regions** (finding 4). Accept a repeat or a real plank or tile size with a library floor in `author_scene` rooms and `floorRegions`, as `paint` already does for textured materials.
3. **Library materials on piece slots** (finding 5). Let a module name a library material for a slot (for example `userData.library = 'library:fabric-linen'`), so a sofa can be linen and a table walnut with real texture.
4. **Small contract fixes** (finding 10): make `save_scene`'s schema match its description, and let `design_brief` read a one-room request without building wording.

### Next: let the agent see and judge

5. **A picture host for `view_scene`** (finding 1). Done in code, not yet enabled on the VM: `packages/scene-view` runs the viewer in a headless Chromium beside the MCP, from the session's own scene, so an agent checks a room with no tab open, from outside, from inside a floor, or at eye level in a room (`interior: { zoneId }`). It was chosen over bridging to an open editor tab because the agent's scene is a detached, unsaved session scene that no tab shows, and a tab needs a person signed in. Still to do: named camera views (from each corner at eye height, from the door) and an `author_scene` field for the walkthrough start.
6. **Site location** (finding 9). Let the agent set latitude and longitude for a site, so daylight follows the real sun path, and show it in the sky panel.
7. **A realism check in `verify_scene`**, limited to what can be measured: texture scale against real plank and tile sizes, rooms with no artificial light, pieces left in flat colour where a library material exists, and lights aimed at nothing.

### Later: close the gap to a photograph

8. **Lighting that shows** (finding 7): shadow-casting spots with visible falloff, bulb glow and bloom, and ambient occlusion in the live view; a still "photo" render (for example path traced) for presentations.
9. **Translucent materials** (finding 8): transmission and alpha for woven rattan, sheer fabric and paper, kept apart from glass.
10. **A tropical material set** (finding 6): travertine, terrazzo variants, teak, rattan and cane, limewash, terracotta and woven textiles, with correct real-world scale.
11. **Design on the scanned room**: start `author_scene` from the room `propose_room_from_scan` measured on the phone, and sample wall and floor colours from the scan photos, so the design sits in the real space with its real dimensions.
12. **See it in place**: place the designed furniture in the real room through the Android app's AR session, at true size, before anything is bought or built.
13. **Hand-over for building**: measured plan and elevations, a finish schedule and a lighting plan generated from the scene. Costing stays out of scope, as in the [charter](README.md).

## How to repeat the test

Use the `pascal-3d` skill on the deployed MCP: `create_project`, `design_brief` with every axis, one `author_scene` payload, `verify_scene`, then fix what the gate report and `verify_scene` name and send the whole payload again with `replace: true`. Once the VM has a Chromium (item 5), check the result with `view_scene`: once from outside and once with `interior: { zoneId }`. Until then, look at the result in the editor's Preview and walkthrough modes.
