# Photo renders

Two commands turn a Spatial Studio scene into a photo-like picture. Background and the technique list: [REALISM.md](../../docs/spatial-studio/REALISM.md).

## Setup

- **Blender 5** (tested with the 5.3.1 app). The `bpy` module (`pip install bpy==5.3.1` on Python 3.13, about 255 MB on macOS) should work the same way but has not been run with these commands.
- **Chromium,** for the export only: set `PASCAL_VIEW_CHROMIUM` to a Chrome or Chromium binary.
- **Built packages,** for the export only: `bun install`, then `bunx turbo build --filter=@spatial-studio/scene-view-page`.

## 1. Export the scene as a GLB

Get the scene as JSON with the MCP tool `export_json`, or the editor's JSON export. Then:

```bash
node tools/realism/export-glb.mjs scene.json scene.glb
```

The editor's own GLB export uses the same exporter, so a file from it should work too and lets you skip this step; that has not been tried.

Furniture made with `add_object` is stored beside the MCP server's database. The command finds it from `PASCAL_DATA_DIR` or `PASCAL_DB_PATH`, or from `PASCAL_VIEW_ARTIFACTS_DIR`, and stops if a piece is missing. For a scene on a remote server, use the editor's export.

Textures are read from `apps/editor/public` (`PASCAL_VIEW_ASSETS_DIR` overrides it). Only part of the material library is stored there: among others, the roof shingles, lap, batten and vinyl siding, fabrics, leathers, concretes and metals. A missing texture draws white and the command warns about it; choose a stored finish, or set `PASCAL_VIEW_ASSETS_URL` to an origin that serves the rest.

## 2. Render

```bash
python tools/realism/render_photo.py scene.glb -o photo.png --look golden
```

With Blender installed instead of `bpy`:

```bash
blender -b -P tools/realism/render_photo.py -- scene.glb -o photo.png --look golden
```

The command ends with a `PHOTO {...}` line holding the camera, target, field of view and sun it used. Pass the same values back to get the same frame.

| Option | Use |
|---|---|
| `--look noon\|golden\|overcast\|dusk\|night` | Light, sky and exposure together. `dusk` and `night` switch on a lamp in each room |
| `--camera x,y,z --target x,y,z --fov 40` | The same camera as `view_scene` (`camera.position`, `camera.target`, `camera.fov`). Set `--size` to its aspect |
| `--from corner\|front\|back\|left\|right` | When you give no camera: frame the walls, floors and roofs from this side |
| `--sun-azimuth`, `--sun-elevation`, `--exposure` | Adjust the look. Azimuth is clockwise from the top of the plan (-Z) |
| `--hdri sky.hdr` | Light with a sky image in place of the physical sky |
| `--ground soil\|wet\|plain\|none` | `wet` shows reflections |
| `--haze 0.002`, `--clouds 0.4` | Atmosphere. Clouds are painted on the sky |
| `--dof 2.8` | Depth of field, focused on the target |
| `--particles dust\|rain`, `--motion-blur 0.2` | Effects |
| `--sss skin,wax` | Subsurface scattering for materials with these words in their name. Subtle on large objects |
| `--lamps 60` | Watts per room lamp, `0` to turn them off |
| `--no-enhance` | Keep flat materials exactly as exported |
| `--samples 32 --size 800x500` | A quick draft |

By default the renderer adds varying roughness, fine relief and rounded edges to materials that have no maps, and turns materials named `glass` into thin glass that lets sunlight in.

## Limits

- A GLB holds no lights. Room lamps are placed at the middle of each room zone.
- The export needs zones for room lamps; a scene without them has none.
- Particles are still copies, not a simulation.
- Some geometry holds both faces, such as code-authored objects, and so do two-sided surfaces in GLBs exported before 28 December 2026. The renderer drops the copies; other programs may draw them black or flickering.
- A GPU is used when Blender finds one. On an Apple M4 Pro the painted demo house took 13 s at 1600 x 1000 on the GPU and 22 s at 800 x 500 on the CPU. Only the Metal GPU route has been run.
