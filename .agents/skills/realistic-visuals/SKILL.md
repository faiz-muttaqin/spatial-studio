---
name: realistic-visuals
description: Make a photo-like picture from a Spatial Studio scene, or make a scene look more realistic. Use when asked for a realistic, photographic or presentation render, or for better light and materials.
metadata:
  internal: true
---

# Realistic visuals

Read [tools/realism/README.md](../../../tools/realism/README.md) for commands and [REALISM.md](../../../docs/spatial-studio/REALISM.md) for what each technique does.

## Before changing anything

1. Get a reference photo, or write a short look brief: time of day, sun direction, lens, real sizes, materials.
2. Fix one camera (position, target, field of view) and keep it for every comparison.

## Order

Geometry, light, material, contact, camera, atmosphere, effects. One change per round.

## In the model

- Finish surfaces with `paint` and a library material found by `search_materials`. This works on an `add_object` piece too: `role` is the slot name without `slot_` (material `slot_seat` is role `seat`).
- Not every library texture is stored in the repository. `export-glb.mjs` warns when one is missing; repaint with a finish it can read.
- `add_object` code cannot carry image textures. Do not try `DataTexture` or canvas; paint the slot instead.
- Light the check the way the photo will be lit: `view_scene` takes `sun: { azimuth, elevation }` or `timeOfDay`, and `exposure` in stops.
- Check with `view_scene` and the same `camera` each round. A surface drawn white may mean its texture is not stored where the picture host reads; try another finish.

## The photo

1. `export_json`, then `export-glb.mjs`, then `render_photo.py` with the same camera.
2. Draft with `--samples 32 --size 800x500`; finish with the default quality.
3. Open the image and look at it. Crop into the part you changed. Compare brightness and colour of sky, ground and main object with the reference.
4. Say in one sentence what got better or worse, then change one thing.
5. Remove any effect you cannot see by turning it off.

## Report

Give the images from the same camera, what changed, the render time and device, and anything you did not verify.
