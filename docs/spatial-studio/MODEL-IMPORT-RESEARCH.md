# Blender and CAD import evaluation

This evaluates candidates for the workspace library. The deployed uploader accepts self-contained GLB and STL. Neither `.blend` nor `.dwg` uploads are implemented here.

## Candidates

| Input | Candidate | What it supplies | Gaps |
| --- | --- | --- | --- |
| `.blend` | [Blender CLI](https://docs.blender.org/manual/en/latest/advanced/command_line/arguments.html) and its glTF exporter | Opens a Blender project and exports GLB in a background process | Missing external files, unsupported shader nodes, modifiers and animation need reporting and fixtures. Evaluate output size and memory. |
| `.dwg` | [LibreDWG](https://github.com/LibreDWG/libredwg) `dwg2dxf`, or [libredwg-web](https://github.com/mlightcad/libredwg-web) | Native parser and WASM parser for DWG entities | Parsing does not tessellate ACIS solids into triangles. Unsupported entities and DWG versions must be reported. The library and WASM package are GPL-3.0-or-later and GPL-3.0 respectively. Assess distribution obligations before bundling either. |
| `.dwg` | [FreeCAD DWG import](https://github.com/FreeCAD/FreeCAD-documentation/blob/main/wiki/FreeCAD_and_DWG_Import.md) | Uses an external DWG converter to get DXF | Its documentation describes limited DWG support and identifies a separate 3D DWG conversion path. Do not assume a DWG → DXF → GLB pipeline preserves solids. |

On 2026-12-16, a temporary Node test used `@mlightcad/libredwg-web` 0.9.12 and LibreDWG repository test fixtures at commit `bb17971`. The raw reader returned error 0 for `sample_2000.dwg`, `sample_2018.dwg`, `2000/entities-3d.dwg` and `2018/PolyLine3D.dwg`. The wrapper exposed 15 typed entities for `entities-3d`, including a `3DFACE`, and one `POLYLINE3D` for the other. This does not establish whether AutoCAD ACIS 3D solids or complete user drawings can be converted to a correct GLB. The WASM file was 7.6 MiB on disk. On this VM the observed raw read was 16–45 ms per 19–28 KB fixture after startup. A ten-byte invalid file returned error code 2048 while still returning a data pointer, so callers must check the error code before using the result. These small samples are not a production benchmark.

## Blender conversion trial

On 2026-12-16, a temporary Ubuntu 26.04 container installed Blender 5.0.1 and `python3-numpy`. It generated a `.blend` with a 0.4 × 0.3 × 1 m box and exported it through Blender's background glTF exporter. The first 2,036-byte GLB passed `isEmbeddedItemGlb`, and Three.js `GLTFLoader` reported bounds of approximately 0.4 × 1 × 0.3 m after Blender's Z-up to glTF Y-up conversion. Export itself reported 0.011 seconds for this trivial model. This is not a performance result for real projects.

The initial minimal installation lacked NumPy, so export failed until `python3-numpy` was installed. Blender also printed a missing Draco library warning. The uncompressed GLB still succeeded, and the current editor expects uncompressed meshes. The temporary image with dependencies measured about 1.91 GB. This is a trial image size, not a final optimized production image.

The conversion ran as an unprivileged user in a read-only container with no network, dropped capabilities, a private writable directory, CPU and memory limits, and automatic Blender scripts disabled. These controls are a starting point, not proof that the full upload pipeline is secure. In the first synthetic fixture, the diffuse-color-only red material exported grey. A second fixture using a Principled BSDF base color exported the red RGB values as expected. Both had no textures. Packed and external images, richer shader graphs, animation, complex modifiers, failure recovery, resource usage and real user files remain untested.

A follow-up [benchmark](MODEL-IMPORT-BENCHMARK.md) compares Blender, a JavaScript reader, a Rust DWG-to-GLB exporter and LibreDWG WASM.

The [import and review flow](MODEL-IMPORT-FLOW.md) tracks how to retain original detail, compare a candidate, and optionally make a separate simplified variant.

## Proposed route

Keep direct browser-side GLB and STL import. For `.blend`, evaluate an optional isolated conversion worker, with the binary installed in a pinned image at build time. The existing local Blender script runner is for trusted code and explicitly says it is not a sandbox. Do not expose it as an upload service.

The worker should accept an authenticated upload into an isolated temporary directory, disable automatic scripts, run without network or access to project data and credentials, and enforce measured limits on file size, time, memory, output and concurrency. Invoke a fixed executable with argument arrays. Collect warnings, measure dimensions and validate the resulting GLB before exposing it to the existing preview and workspace save flow. Preserve original files according to an explicit retention policy. Report missing external assets. Include the Blender version and export options in results. A worker is optional for installations that do not want the extra image or conversion workload.

For DWG, start with an inspect operation that reports DWG version, units, entity types and unsupported solids. Test representative 2D, mesh and ACIS fixtures before selecting a geometry path. Offer clear failure rather than save a partial object as complete. Consider user-side STEP/GLB/STL export for 3D solids, and a separate 2D drawing import path. Evaluate any proprietary converter's deployment and redistribution terms independently.

Acceptance for a future implementation includes automated import fixtures, unit and axis checks, geometry and material comparisons, error and timeout cases, concurrent requests, offline/no-network tests, authorization, cleanup and browser preview. The MCP surface should expose capability discovery, conversion status, warnings and the resulting asset ID, with both editor and agent using the same conversion contract.

## Follow-up benchmark

[Agent handoff and asset-budget experiments](MODEL-IMPORT-BENCHMARK-NEXT.md) proposed the next research spike; its results are in [MODEL-IMPORT-BENCHMARK-FOLLOWUP.md](MODEL-IMPORT-BENCHMARK-FOLLOWUP.md): OpenCADStudio, acadrust and OCCT built and measured on real DWG/STEP solids against an independent ground truth, asset-size tiers measured up to 256 MiB, and glTF-Transform/gltfpack/Draco/KTX2 measured for fidelity and editor-schema compatibility. [MODEL-IMPORT-CONVERTER-DECISION.md](MODEL-IMPORT-CONVERTER-DECISION.md) finalizes the converter selection on that evidence, with conversion profiles and the adapter contract for [PR #34](https://github.com/faiz-muttaqin/spatial-studio/pull/34)'s asset-import lifecycle. Production limits remain unchanged.
