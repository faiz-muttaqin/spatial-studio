# Photo-like pictures from Spatial Studio

How an agent or a person turns a Spatial Studio scene into a picture that looks like a photograph, what each realism technique does, and where Spatial Studio stands on it. The tools are in [`tools/realism`](../../tools/realism/README.md). Related: [INTERIOR_REALISM.md](INTERIOR_REALISM.md) records an earlier interior test.

## Two routes

| | Model view (`view_scene`, editor) | Photo render (Blender Cycles) |
|---|---|---|
| Method | Real-time raster, three.js 0.187 | Path tracing: follows light as it bounces |
| Good for | Checking the design while you build it | A final still |
| Light, shadow, reflection | Approximated, each effect built separately | Physically based, mostly free |
| Needs | The editor, or a headless Chromium | A GLB export and Blender |

Use both: build and check in Spatial Studio, then render the same camera as a photo.

```text
Spatial Studio scene ── export-glb.mjs ──▶ GLB ── render_photo.py ──▶ photo.png
        │                                                  ▲
        └── view_scene (position, target, fov) ── same camera
```

## Order of work

Do not start a later stage to hide a problem in an earlier one.

1. **Geometry:** real sizes, rounded edges.
2. **Light:** one clear sun or lamp, sky fill, soft shadows.
3. **Material:** base colour, then roughness variation, then fine relief.
4. **Contact:** shadows where objects meet.
5. **Camera:** exposure and tone mapping, then depth of field.
6. **Atmosphere:** haze. Start lower than feels right.
7. **Effects:** reflections, particles, motion blur, only if the picture needs them.

Change one thing, render the same camera, look at the image, then decide.

## The fourteen techniques

"Photo route" is what `render_photo.py` does. "Spatial Studio" is what an agent can do today in the model itself.

| # | Technique | What it does | Photo route | Spatial Studio today |
|---|---|---|---|---|
| 1 | Procedural noise | Random but smooth variation, so large surfaces do not look flat or tiled | On by default for flat materials and the ground | Own JavaScript noise in `add_object` (geometry and vertex colour). TSL noise cannot be imported |
| 2 | Normal maps | Fakes small relief by bending the surface direction | Keeps maps from the GLB; adds fine bump and rounded edges | Library finishes and `paint` with `texture.normalMap` |
| 3 | Roughness map | Varies gloss across a surface | On by default for flat materials | Library finishes. `paint` materials cannot set a roughness map |
| 4 | Ambient occlusion | Darkens corners and contact points | Comes from path tracing, no setting | Automatic (screen space) |
| 5 | HDRI sky | A sky image or model that lights the scene | Physical sky by look, or `--hdri` | Procedural sky that follows the site's location, with a sun the agent places (see [Light in `view_scene`](#light-in-view_scene)). HDRI files cannot be loaded |
| 6 | Soft shadows | Shadow edges that soften with distance | Sun size per look | Automatic for the sun |
| 7 | Planar reflection | Mirror image on a flat surface | Any glossy surface reflects; `--ground wet` | Missing |
| 8 | Subsurface scattering | Light entering skin, wax or marble | `--sss name` | Missing |
| 9 | Procedural geometry | Shapes made by code | Uses the exported shapes | Strongest area: `add_object`, `author_scene` |
| 10 | PBR textures | Colour, roughness and normal images that agree | Uses textures in the GLB | Library finishes and `paint`. `add_object` code cannot carry image textures, but `paint` can give its slots a library finish |
| 11 | Atmospheric scattering | Distance haze and sky colour | `--haze` | Distance haze from about 250 m; not adjustable |
| 12 | Volumetric light, clouds, ambient fill | Visible light shafts, sky clouds, soft bounce light | `--haze` shows shafts; `--clouds` paints a sky layer (not volumetric); fill comes from path tracing | Flat sky clouds and room fill; no light shafts |
| 13 | Particles | Rain, dust, sparks | `--particles dust` or `rain`, as static copies | No particle tool; static points or instances from `add_object` |
| 14 | Motion blur | Smear from movement during the exposure | `--motion-blur` (camera travel) | Missing |

Path tracing gives 4, 6, 7, 8, 12 (shafts) and 14 without separate systems. That is why the photo route is the shortest way to a realistic still.

## Light in `view_scene`

| Input | What it sets | Values |
|---|---|---|
| `lighting` | A preset of time and weather | `current` (default, the same fair midday as `day`), `day`, `overcast`, `sunset`, `dusk`, `night` |
| `sun` | Where the sun stands | `azimuth` 0 to 360 on the plan's compass (0 north, 90 east), `elevation` -18 to 90 degrees |
| `timeOfDay` | The site's own sun today, instead of `sun` | `"HH:MM"` in local sun time (about 12:00 the sun is highest) |
| `exposure` | Stops over or under the automatic exposure | -3 to 3, default 0 |

`sun` and `timeOfDay` cannot be given together, nor with `sunset`, `dusk` or `night`, which are times of their own; `day` and `overcast` set the weather beside them. A site with no recorded location gets an assumed one for `timeOfDay`, and the answer says so. A renderer that does not confirm a sun or exposure is refused (`view_light_unconfirmed`) instead of returning a picture in another light.

## What was checked

On 28 December 2026 with the Blender 5.3.1 app on an Apple M4 Pro.

- A four-stage test (the same shapes with light, then material, then camera and haze added): light and material changed the picture most. The camera stage mainly calmed highlights and softened the horizon.
- The demo house, painted with finishes stored in the repository: 13 s at 1600 x 1000 on the GPU and 22 s at 800 x 500 on the CPU, both including start-up.
- One camera in `view_scene` and in the photo gave the same framing.
- The looks and effect switches ran and changed the picture. Subsurface scattering is subtle: on a sphere of 1 m radius it changed 7.6% of the pixels by more than 8 levels of 255.
- Some geometry is built with both faces (code-authored objects, some roof parts, lawns). The renderer drops the copies; without that a code-authored curtain and shade rendered black. The export no longer adds copies of its own: it marks a two-sided material `doubleSided`.

Not checked: the `bpy` module route, Linux and Windows, a photographed HDRI sky (only a generated one), and every real-time technique below.

## For real-time and game work

A game or web viewer cannot path trace every frame, so each effect is its own pass. The installed three.js 0.187 includes nodes for ambient occlusion (`GTAONode`), screen-space reflection (`SSRNode`) and global illumination (`SSGINode`), temporal anti-aliasing (`TRAANode`), bloom, depth of field, motion blur and light shafts (`GodraysNode`). `SSSNode` is screen-space contact shadow, not subsurface scattering. `three-gpu-pathtracer` 0.0.31 declares support for three 0.187 and is an option for an in-browser path-traced still; it has not been tried here.

Which effects pay for their cost depends on what moves:

| Objects | Camera | Use | Skip |
|---|---|---|---|
| Still | Still | Path tracing, baked light, high-resolution textures | Motion blur |
| Moving | Still | Real-time shadows, screen-space AO, planar reflection | Baked shadows on the moving object |
| Still | Moving | Baked light, normal maps, level of detail, haze | Shadow maps redrawn every frame |
| Moving | Moving | Cascaded shadows, screen-space AO, capped particles | Real-time path tracing |

## What to add to Spatial Studio next

Proposals, not commitments. Ordered by how much each helps an agent make a realistic picture.

1. **Weather and lamp control in `view_scene`:** clear or cloudy beside a chosen sun, and lamps on or off by choice. Today weather follows `lighting` (fair or overcast) and lamps follow the sun.
2. **Library finishes from `add_object` code,** so authored furniture gets real roughness and normal maps.
3. **`export_glb` over MCP,** using the headless page as `tools/realism/export-glb.mjs` does.
4. **Roughness and occlusion maps in `paint` materials.**
5. **Mirror and water surfaces** (planar reflection) and bloom in headless pictures.

## Sources

- [Blender](https://www.blender.org): the app, or the [`bpy`](https://pypi.org/project/bpy/) module for scripting without it.
- [three.js](https://github.com/mrdoob/three.js) and [three-gpu-pathtracer](https://github.com/gkjohnson/three-gpu-pathtracer).
- [Poly Haven](https://polyhaven.com/our-api): CC0 skies and textures. Its live API asks for a credit and a named `User-Agent`. Nothing here downloads from it.
- Texture licences for the shipped material library are recorded in [ASSETS.md](../../ASSETS.md); check them before reusing a texture outside the product.
