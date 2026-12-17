# Model import benchmark

Measured 2026-12-16 on the Spatial Studio VM, x86-64 AMD EPYC 9355P. Each case ran three times sequentially in fresh containers limited to two CPUs and 2 GiB RAM, with network disabled. Times below are medians. Peak memory is the highest of the three process measurements, not container RSS. The original files were read locally and were not uploaded to a third party. The existing production service was not modified.

Results, fixture generator, runners and render images are in [benchmarks/model-import](benchmarks/model-import/). These are a targeted sample rather than a production capacity test. Browser and mobile rendering, network transfer, queueing, container startup, cold image pulls and concurrent requests are not included.

## Blender files

Blender 5.0.1 ran in Ubuntu 26.04 with NumPy. Each time includes launching the Blender child process, loading the file and exporting a GLB with `export_apply=True`. Peak memory is `getrusage(RUSAGE_CHILDREN).ru_maxrss`. Outputs went through the current `isEmbeddedItemGlb` validator. The synthetic cases were created by `make-cases.py`.

| Fixture | Input | Median | Peak RSS | GLB | Quality observation |
| --- | ---: | ---: | ---: | ---: | --- |
| Small box with Principled material | 455,714 B | 0.932 s | 274.4 MiB | 2,036 B | 12 triangles, red material, dimensions 0.4 × 1 × 0.3 m after Z-up conversion |
| Packed checker texture and bevel modifier | 463,830 B | 0.877 s | 276.5 MiB | 15,712 B | 188 triangles and one embedded image with modifier applied |
| 400 separate boxes | 2,961,544 B | 1.773 s | 301.8 MiB | 578,624 B | 400 meshes, 4,800 triangles, measured bounds 11.8 × 1 × 9.8 m |
| Blender 2.76 default | 454,000 B | 0.735 s | 271.7 MiB | 1,672 B | 12 triangles |
| Blender 2.52 Suzanne with subdivision | 86,253 B | 1.103 s | 376.0 MiB | 14,998,040 B | 251,904 triangles, just under the editor's 16 MiB limit |
| Blender 2.48 packed UV texture | 142,260 B | 0.803 s | 273.9 MiB | 1,340 B | Source contains a packed 512 × 512 image, exported GLB has no image; whether it is visibly used in the source was not checked |

The legacy fixtures come from [Assimp's BLEND test corpus](https://github.com/assimp/assimp/tree/master/test/models/BLEND). They are test fixtures and are not included in this repository. The `.blend` source and GLB of the generated textured bevel were rendered separately in Blender Cycles with the same camera and lighting at 192 × 192, 8 samples. The mean absolute difference of loaded linear RGB was 0.00000078 and FFmpeg reported PSNR 86.0 dB. This verifies that one synthetic case under one renderer, not all shaders or actual browser output. Compare [the source](benchmarks/model-import/source-render.png) and [the GLB](benchmarks/model-import/glb-render.png).

On the bevel fixture the default Blender export produced 12 triangles, omitting the evaluated bevel. `export_apply=True` produced 188 triangles. The old packed-texture example contained an image that was absent from the export, though the test did not establish whether it was used by a visible material. Report material and missing-asset warnings and review output geometry before publishing. Subdivision can grow a small input close to the 16 MiB GLB ceiling. Morph targets and animation with modifiers need separate tests before enabling a universal setting.

`@arcue/blend` 0.1.0 is an MIT JavaScript reader, not a Rust converter. It was measured in the production Node 22 editor image with the same resource limits. Time starts after Node startup, module loading and reading input bytes and ends after parsing. Peak RSS is Node's `process.resourceUsage().maxRSS`. It returns scene data rather than GLB.

| Synthetic fixture | Median parse time | Peak RSS | Result |
| --- | ---: | ---: | --- |
| Small box | 0.068 s | 72.1 MiB | One mesh, one material |
| Textured bevel | 0.070 s | 72.3 MiB | One image and `modifier-not-applied` warning |
| 400 boxes | 0.374 s | 97.3 MiB | 400 meshes |

The three Blender 2.48–2.76 fixtures were refused with `too-old`. The time figures measure different workloads and are not a conversion speed ratio. This reader is a candidate for lightweight preview and inspection, subject to a scene-to-GLB adapter and quality tests. It is not a replacement for Blender evaluation of arbitrary modifiers.

## DWG files

Fixtures come from [LibreDWG test-data at bb17971](https://github.com/LibreDWG/libredwg/tree/bb17971e1952e9defc923abb54803447d0555d1f/test/test-data). The two candidates perform different work. `dwg-rs` Apache-2.0 pre-alpha at [5f840b0](https://github.com/DrunkOnJava/dwg-rs/tree/5f840b07d4bbffd35f6949aa8022c6e4a80c20e1), built with Rust 1.91.1, generated GLB. `@mlightcad/libredwg-web` 0.9.12 GPL-3.0 parsed the file through WASM and did not generate GLB. WASM time includes initializing the module and reading data into its virtual filesystem, but excludes Node startup and the initial host file read. Rust time includes launching the executable and reading and writing the files, but excludes Docker startup. Rust RSS comes from a Python subprocess wrapper and can include the forked parent's memory footprint.

| Fixture | Input | Rust median / peak | Rust output | LibreDWG WASM median / peak | Reader result |
| --- | ---: | ---: | --- | ---: | --- |
| `sample_2000` | 22,027 B | 0.0024 s / 12.2 MiB | 4,460 B, 5 line primitives | 0.1325 s / 103.5 MiB | 0 |
| `sample_2018` | 19,848 B | 0.0028 s / 12.1 MiB | 4,460 B, 5 line primitives | 0.1166 s / 114.2 MiB | 0 |
| `2000/entities-3d` | 23,955 B | 0.0019 s / 12.2 MiB | 8,844 B, 12 line primitives and one triangle primitive | 0.1368 s / 113.2 MiB | 0 |
| `2018/PolyLine3D` | 27,819 B | 0.0024 s / 12.2 MiB | 436 B, no mesh | 0.1407 s / 115.4 MiB | 0 |
| `example_2010` | 450,071 B | 0.0081 s / 12.2 MiB | 153,528 B, 134 primitives including 2 triangle primitives | 0.2143 s / 151.4 MiB | 4 |
| `2018/Dynblocks` | 2,179,277 B | 0.1467 s / 62.0 MiB | 27,379,488 B, 46,938 line primitives | 0.4371 s / 193.4 MiB | 4 |
| `2004/material` | 1,466,173 B | 0.0065 s / 12.2 MiB | 436 B, no mesh | 0.1492 s / 119.4 MiB | 0 |
| `2000/TS1` | 418,007 B | 0.0041 s / 12.1 MiB | 35,892 B, 57 primitives including one triangle primitive | 0.1591 s / 128.6 MiB | 4 |

LibreDWG code 4 is its non-critical `DWG_ERR_UNHANDLEDCLASS` bit, so it must be reported rather than treated as clean success. No GLB was generated by the WASM trial. Two R14 sample DWGs included with `dwg-rs` failed with a section-map error. For `sample_2000`, `sample_2018` and `entities-3d`, `isEmbeddedItemGlb` returned true even though most or all primitives were lines. The empty `PolyLine3D` result was rejected. A successful process and structural validation therefore do not prove a usable 3D object.

The Rust exporter source says unsupported entities are silently skipped and one white material is shared. Its 27.4 MB output exceeds the current 16 MiB limit. The test did not establish preservation of ACIS solids, dynamic blocks, units, material assignments or equivalence to AutoCAD. These outcomes are unsuitable for automatically publishing complete furniture models.

## Decision

Use Blender as the leading candidate for a separately isolated `.blend` → GLB worker, starting with static items and an explicit evaluated-modifier policy. Retain and expose warnings and preview, and reject results beyond current GLB limits. A production worker, upload endpoint, MCP conversion contract and browser integration have not been implemented or deployed.

Use LibreDWG WASM for a prototype of DWG inspection only after reviewing GPL distribution obligations. Treat `dwg-rs` as an experimental candidate for drawings and mesh-based DWG, with feature coverage checks and explicit incomplete-output reporting. Neither tested path establishes reliable conversion of 3D DWG solids to GLB. More representative licensed AutoCAD 3D fixtures and a validated tessellation path are required to choose a solid converter. STEP and STL exports from the source application remain practical interchange options while that work is evaluated.
