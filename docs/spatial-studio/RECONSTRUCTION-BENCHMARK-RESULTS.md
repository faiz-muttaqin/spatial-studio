# Reconstruction engines on the server: measured results

Measured 2026-12-17 on the production VM (4 vCPU, 16 GB RAM, no GPU), with public and synthetic data and no phone. This executes the server part of the plan in PR #45, in two passes: an initial comparison of engines, then a verification pass before the Android session (provenance, stricter scoring, a capture reader, scale, isolation, objects, textures). It selects nothing for production: that waits for the Android session ([requirements below](#what-the-android-session-needs-to-provide)).

Harness and commands: [`tools/reconstruction-bench/`](../../tools/reconstruction-bench/README.md). Raw results: [`benchmarks/reconstruction/results/`](benchmarks/reconstruction/results/). Sample output: [`tum-desk-sample.glb`](benchmarks/reconstruction/tum-desk-sample.glb), made by the initial pass from TUM RGB-D `freiburg1_desk` (Sturm et al., CC BY 4.0).

## In short

- **A CPU-only pipeline works end to end, without PyTorch.** Posed RGB-D keyframes, Open3D TSDF fusion, simplification and texture baking turn a 40-keyframe scan into a textured GLB of about 1 MB in about 6 seconds and under 300 MB of RAM. No model and no GPU are needed.
- **Calibrate the depth sensor before adding a neural network.** ARKit depth reads about 2% short in all four homes tested. One factor, fitted on one home and applied to the other three, cuts depth error from 2.44 to 1.56 cm, more than PromptDA does (1.76 cm), at no compute cost.
- **For small holes, copying the nearest reading is as good as a model.** Filling holes up to 4 px with the nearest measured depth and filling the same pixels with PromptDA give the same mesh score (F@5cm 0.760 and 0.763), and the copy costs 8 ms per frame. PromptDA pays off only if it replaces the depth everywhere (F 0.84), and then every triangle is inferred and precision drops from 99% to 87%.
- **Measured and inferred surface stay separate, down to the GLB.** Each triangle is labelled measured, inferred or unknown, estimated depth cannot move measured triangles, and the export has one node per class.
- **Keep the phone's poses.** Without them COLMAP registered 2 to 15 of 40 room keyframes. A naive ICP pose-graph refinement made good poses worse.
- **A room outline is not yet something to trust unattended.** With the floor height, Spatial Studio's existing proposal gets 24 of 24 rectangular rooms right. L-shaped rooms pass a strict check (corners and walls, not just area) in 13 of 24 even with floor and ceiling planes, while 23 of 24 have the floor area within 2%.
- **Glass and mirrors are not solved by any of this.** In synthetic rooms 17% of the fused surface ended up outside a room with a glass wall, and 24% behind the wall of a room with a mirror.
- **Large multi-view models do not fit this server.** MapAnything took about 20 s per frame and 4.7 GB of RAM, and was still less accurate than PromptDA-small on the same frames.

## Recommended profiles

All on three cores, 40 keyframes, 20k triangles, 1024 px texture, in containers on this VM ([section 7](#7-a-runtime-without-pytorch)).

| Profile | Pipeline | Use it for | Wall time | Peak RAM |
| --- | --- | --- | ---: | ---: |
| **Measured** (default) | device depth factor → TSDF, 2 cm → simplify → xatlas + texture → GLB | Anything with usable depth | 5.9 s | 290 MB |
| **Small holes filled** | the same, plus nearest-reading fill up to 4 px, labelled inferred | When pinholes and ragged edges bother the viewer | 6.5 s | 300 MB |
| **Completed**, opt-in | PromptDA-small INT8 on ONNX Runtime; fuse its depth in place of the sensor's when a complete-looking surface matters more than precision | Sparse depth, preview use. All of it is inferred | about 14 s | 320 MB |
| **High quality**, GPU | Not measured. First candidates: MapAnything with intrinsics, poses and depth; a Gaussian splat (Brush) as a separate visual layer | Later, if a GPU worker exists | Unknown | Unknown |

The time for the completed profile was measured with the model's depth used to fill holes; the model itself is nearly all of the extra cost.

## Method

- **Data.** Four [ARKitScenes](https://github.com/apple/ARKitScenes) validation videos, each from a different home, 40 keyframes each (sharpest frame per time window). Reference depth is the dataset's laser-scanner depth, which no engine sees. One home (`48458489`) was used to choose parameters and to fit the depth factor; the tables below are the mean of the other three (`45261179`, `42898818`, `48018367`). TUM RGB-D `freiburg1_desk` is used for trajectories and the public sample. Synthetic rooms have exact walls, optional glass, mirror and pose drift.
- **ARCore-like depth** is made from the laser depth: 160 px wide, spatially correlated noise, 25% holes biased towards low-texture areas, rated confidence ([`degrade.py`](../../tools/reconstruction-bench/bench/degrade.py)). It is an assumed error model, not a phone recording.
- **Scores.** Depth error is against the laser depth with no scale or pose fit, and frames for which an engine returned nothing are counted as missing. Mesh scores compare points sampled on the mesh with points from the laser depth: precision is the share of reconstruction within the threshold of the reference, completeness the share of the reference within the threshold of the reconstruction, F their harmonic mean.
- **What precision cannot see.** Surface more than 15 cm behind a reference surface is left out of precision, because it cannot be told apart from unobserved space. So the scores also report the share left out, the share of surface standing in space the laser saw through (*free space*, false surface in front of the real one), the share of camera rays that hit the reference and also hit the mesh within 5 cm (*coverage*), and, where the room outline is known, the share of surface outside its walls.
- **Isolation.** Engines run in containers with no network and with capped CPU and memory, sharing the VM with production. The hypervisor took up to 37% of CPU time during some runs, so treat wall times as ±50% and compare scores, or CPU seconds, first.
- **Repetition.** Fusion was timed three times per configuration and produces the same surface each time; end-to-end times, runtime comparisons and RTAB-Map were run three times. Model accuracy was measured once per home.

## Results

### 1. LiDAR-class depth (iPad, mean of three held-out homes)

| Depth fed to fusion | Depth MAE | Mesh F @ 2 cm | Mesh F @ 5 cm | Median surface error | Chamfer | Extra time per frame, 3 cores |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Sensor, as recorded | 2.44 cm | 0.66 | 0.93 | 1.12 cm | 2.49 cm | none |
| Sensor × 1.0174 | **1.56 cm** | 0.77 | 0.94 | 0.73 cm | 2.11 cm | none |
| PromptDA-small, 504 px | 1.76 cm | 0.78 | 0.94 | 0.74 cm | 2.06 cm | ~0.35 s |
| PromptDA-small, 756 px | 1.64 cm | **0.79** | **0.95** | **0.71 cm** | **2.00 cm** | ~1 s |
| PromptDA-small "transparent" weights, 504 px | 1.74 cm | 0.79 | 0.95 | 0.72 cm | 2.03 cm | ~0.35 s |
| *Laser depth through the same fusion (upper bound)* | *0* | *0.88* | *0.95* | *0.53 cm* | *1.69 cm* | |

The range bias was −2.1%, −2.0% and −1.7% in the three homes and −1.7% in the tuning home. After the single factor it is −0.4%, −0.3% and +0.1%. Most of what PromptDA appears to add on this sensor is this correction.

### 2. ARCore-like depth (same three homes)

| Depth fed to fusion | Depth MAE where the sensor measured | Mesh F @ 2 cm | Mesh F @ 5 cm | Completeness @ 5 cm | Precision @ 5 cm | Median surface error |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Sensor, confidence ≥ 128 | **4.41 cm** | 0.56 | 0.75 | 61% | **99%** | **0.65 cm** |
| Sensor, all confidences | **4.41 cm** | 0.56 | 0.78 | 68% | 93% | 0.79 cm |
| PromptDA-small on every frame | 4.69 cm | **0.60** | **0.84** | **82%** | 87% | 1.15 cm |
| *Laser depth (upper bound)* | | *0.88* | *0.95* | *92%* | *100%* | *0.53 cm* |

There is no free win here. The model buys completeness with precision, and does not make the pixels the sensor measured more accurate. Filtering its input prompt by confidence did not help.

### 3. Filling holes: geometry against PromptDA

Measured depth is fused first. Each method then proposes depth for pixels without a reading, and only surface the first fusion lacks is added, labelled inferred. Mean of the three held-out homes; the hole-size limit of each method was chosen on the tuning home.

| Method | Largest hole filled | F @ 5 cm | Completeness @ 5 cm | Precision @ 5 cm | Precision of the added surface | Free space | Depth MAE in the filled pixels | CPU per frame |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| None | | 0.751 | 61% | **98.7%** | | 1.2% | | 0 |
| Nearest reading | 4 px | 0.760 | 63% | 97.4% | **79%** | **1.2%** | 6.4 cm | **0.008 s** |
| Harmonic (inverse depth) | 4 px | 0.761 | 63% | 97.4% | 42% | 1.8% | 7.1 cm | 0.043 s |
| Guided by the photo (joint bilateral) | none | 0.765 | 65% | 93.3% | 70% | 3.1% | 6.3 cm | 0.18 s |
| PromptDA-small, same pixels | 4 px | 0.763 | 64% | 95.5% | 78% | 1.8% | **5.2 cm** | about 0.4 s |
| *PromptDA-small replacing all depth* | | *0.843* | *82%* | *87.1%* | *87% (all of it is inferred)* | *5.0%* | | *about 0.4 s* |

- The four fillers are within 0.005 F of each other. PromptDA's values are about 1 cm better inside the holes, which does not reach the mesh score.
- **Prefer nearest with a 4 px limit**: the same quality, no model, and no increase in free-space surface. Harmonic interpolation scores the same overall while more than half of what it adds is wrong, which F alone would have hidden.
- The large gain of PromptDA comes from replacing measured depth and from filling large holes, not from better hole values. That is a different product decision (a completed preview), and it quadruples free-space surface.
- 6 to 13% of the reference surface was not seen by any sensor frame. No method above can be credited with recovering it from measurement.

### 4. Provenance

| Source of a triangle | Label |
| --- | --- |
| Sensor depth the capture declares as raw | measured |
| Sensor depth the capture declares as smoothed; any model output; hole filling; Poisson closing | inferred |
| Depth with no declaration | unknown |

The label is assigned per triangle at fusion, kept in a sidecar through simplification (each class is simplified separately) and written to the GLB as one node per class, with area and triangle counts in the scene extras. The extras' `inferred` is `true` if any triangle is inferred, `false` if all are measured and `null` otherwise; the initial pass wrote `false` unconditionally. A folder of derived depth cannot declare itself measured. These properties are unit tests ([`test_provenance.py`](../../tools/reconstruction-bench/bench/tests/test_provenance.py)), including that measured triangles are identical with and without filling.

### 5. Other depth and geometry models

Screened on the tuning home only. None came close enough to PromptDA-small at a usable cost to justify held-out runs.

| Engine (weights) | Inputs | Frames | Depth MAE | Seconds per frame, 3 cores | Peak RAM |
| --- | --- | ---: | ---: | ---: | ---: |
| *Sensor, as recorded* | | 40 | *2.9 cm* | | |
| *Sensor × 1.0174 (factor fitted on this home)* | | 40 | *1.3 cm* | | |
| PromptDA-small | RGB + depth | 8 | 1.5 cm | 0.4 | 0.5 GB |
| MapAnything (Apache v1) | RGB + K + poses + depth | 6 | 1.8 cm (PromptDA, same frames: 1.6) | 24 | 4.7 GB |
| MapAnything | RGB + K + depth | 6 | 2.7 cm | 20 | 4.7 GB |
| MapAnything | RGB + K | 6 | 13.2 cm | 19 | 4.7 GB |
| MapAnything | RGB | 6 | 31.8 cm | 18 | 4.7 GB |
| MapAnything | RGB + K + poses | 6 | 33.1 cm (worse than without poses) | 36 | 4.7 GB |
| lingbot-depth v0.5 | RGB + depth | 4 | 2.6 cm (PromptDA, same frames: 1.5) | 17 | 2.7 GB |
| lingbot-depth DC | RGB + depth | 4 | 3.0 cm | 17 | 2.7 GB |
| Depth Anything 3 Base | RGB + K + poses | 8 | 6.8 cm | 7 | 2.5 GB |
| Depth Anything 3 Small | RGB + K + poses | 8 | 25.6 cm | 2.6 | 1.4 GB |
| Depth Anything 3 Metric Large, 350 px | RGB | 4 | 5.5 cm | 11 | 3.0 GB |
| DA3 Base, C++/GGML, FP32 / Q8 / Q4 | RGB, then scaled to the sensor | 8 | 5.0 / 5.0 / 4.9 cm | 1.3 to 2.8 | 0.6 / 0.4 / 0.3 GB |
| DA2 Small metric, C++/GGML, FP32 / Q8 / Q4 | RGB, then scaled to the sensor | 8 | 8.8 / 8.9 / 9.2 cm (83 cm unscaled) | ~1.2 | 0.3 / 0.2 / 0.2 GB |

Frame counts differ with cost; where an engine is compared with PromptDA, both were scored on the same frames. Quantising the GGML models did not change accuracy; Q4 was slower than FP32 for DA3 Base on this CPU.

### 6. Runtime and quantisation for PromptDA-small

504 × 378 input, **one core**, 8 frames, median of three runs.

| Runtime | CPU seconds per frame | Model load | Depth MAE |
| --- | ---: | ---: | ---: |
| PyTorch FP32 | 1.31 | 5.3 s | 1.51 cm |
| PyTorch BF16 | 0.48 | 5.3 s | 1.52 cm |
| ONNX Runtime FP32 (100 MB) | 0.65 | 0.7 s | 1.51 cm |
| **ONNX Runtime INT8 (36 MB)** | **0.41** | **0.5 s** | 1.50 cm |
| OpenVINO FP32 | **0.31** | 12.9 s | 1.51 cm |
| OpenVINO, INT8 weights | 0.46 | 14.4 s | 1.51 cm |

For a worker that starts per job, ONNX Runtime INT8 is the best fit: no PyTorch, small, fast to load. The loss is not measurable on the held-out homes either:

| ARCore-like scans, 40 frames each, mean of three homes | Depth MAE, all pixels | Mesh F @ 2 cm | Mesh F @ 5 cm |
| --- | ---: | ---: | ---: |
| PyTorch BF16 | 4.79 cm | 0.601 | 0.843 |
| ONNX Runtime INT8 | 4.76 cm | 0.597 | 0.842 |

### 7. A runtime without PyTorch

[`env/light.Dockerfile`](../../tools/reconstruction-bench/env/light.Dockerfile) holds Open3D, ONNX Runtime, OpenCV, xatlas and fast-simplification. The same 40-keyframe scan, photos to textured GLB, three cores, medians of three runs (cold start: five).

| | Without PyTorch | With PyTorch |
| --- | ---: | ---: |
| Image, compressed | **336 MB** | 927 MB |
| Image, unpacked | **990 MB** | 3,081 MB |
| Python distributions | **10** | 123 |
| Container start until the depth model is loaded | **1.1 s** (1.05 to 1.42) | 7.3 s (7.1 to 8.1) |

| Workflow | Wall | CPU | cgroup peak RAM |
| --- | ---: | ---: | ---: |
| Measured depth only | 5.9 s | 13 s | 289 MB |
| + nearest-reading fill | 6.5 s | 14 s | 300 MB |
| + PromptDA-small INT8, ONNX Runtime | 13.8 s | 35 s | 323 MB |
| + PromptDA-small BF16, PyTorch (the larger image) | 23.8 s | 53 s | 443 MB |

The PyTorch image is the benchmark image and also carries the other engines' dependencies, so a purpose-built PyTorch image would be smaller than 927 MB. The times and memory are not affected by that.

Most of the memory of the initial pass (1.7 GB) was Open3D's voxel grid allocating 20,000 blocks up front. Starting at 2,000 gives the identical surface, triangle for triangle, on both homes checked, at 305 MB instead of 1,712 MB and no slower. `fuse.py` now does that.

### 8. Camera poses

COLMAP (pycolmap 4.2.1, CPU). "cm" is trajectory RMSE after a similarity fit; without poses the reconstruction has no metric scale.

| Input | Desk, 60 frames | Home `48018367`, 40 frames | Home `45261179`, 40 frames |
| --- | --- | --- | --- |
| RGB | 60/60 registered, 1.3 cm | 2/40 | 11/40 |
| RGB + intrinsics | 60/60, 0.7 cm | 8/40 | 11/40 |
| RGB + intrinsics, global mapper | 60/60, 0.7 cm | 8/40 | 15/40 |
| RGB + intrinsics + poses (triangulation only) | *given* | *given* | *given* |

COLMAP is randomised: the counts without poses move between runs (the first cell of the second column was 2 in one run and 7 in another). In the last row the poses are an input, so every image counts as registered by construction; it shows that triangulation runs and says nothing about pose recovery. COLMAP is excellent on a dense, textured desk and unusable as the pose source for sparse room keyframes.

**RTAB-Map** (RGB-D, its own odometry), all 554 frames of the desk sequence: trajectory RMSE 2.7, 2.7 and 3.2 cm over three runs, 3.7 cm with loop closure off (one run), about 30 CPU-seconds and 150 MB. A credible option for a later drift-correction step; not tested on top of ARCore poses.

**ICP + pose graph** (Open3D, [`refine.py`](../../tools/reconstruction-bench/bench/refine.py), untuned): do not enable.

| Given poses | Mesh F @ 5 cm before | after |
| --- | ---: | ---: |
| ARKit poses, home `48458489` | 0.97 | 0.89 |
| Exact poses, synthetic room | 0.94 | 0.42 |
| Poses with 25 cm drift, synthetic room | 0.76 | 0.59 |

### 9. Room outline with Spatial Studio's existing code

`proposeRoom` from `packages/core`, unmodified, on capture bundles (contract v2) of synthetic rooms: two shapes, 12 seeded rooms each, every scan exported twice (walls along the world axes, and the world turned 23° and shifted), three kinds of evidence. 144 proposals.

A proposal **passes** when floor IoU is at least 0.97, it has the right corners, every wall is within 5% of its length and the worst corner is within 15 cm. The last column is what the initial pass counted.

| Room | Evidence in the bundle | Passes, axis-aligned | Passes, turned | Median IoU | Floor area within 2% |
| --- | --- | ---: | ---: | ---: | ---: |
| Rectangle, 4 walls | Depth and poses only | 0 / 12 | 0 / 12 | 0.57 / 0.81 | 0 / 24 |
| | + floor plane | **12 / 12** | **12 / 12** | 0.999 / 0.998 | 24 / 24 |
| | + floor and ceiling planes | **12 / 12** | **12 / 12** | 0.999 / 0.998 | 24 / 24 |
| L-shape, 6 walls | Depth and poses only | 5 / 12 | 3 / 12 | 0.990 / 0.994 | 23 / 24 |
| | + floor plane | 1 / 12 | 1 / 12 | 0.984 / 0.953 | 11 / 24 |
| | + floor and ceiling planes | 6 / 12 | 7 / 12 | 0.992 / 0.994 | 23 / 24 |

- **Floor area is not an acceptance test.** 23 of the 24 L-shaped rooms with both planes have the area within 2%, and 10 of those 23 still have a wrong corner or a wall that is off. The initial pass counted area only and reported 6 of 6; that claim is withdrawn.
- A rectangular room needs the floor height; without it nothing passes (and 6 of 24 get no proposal at all).
- A floor plane without a ceiling plane makes L-shaped rooms worse than depth alone. Send both.
- Ceiling height, where the proposal gives one, is exact to the centimetre in these scans. With a floor plane only, no height is given.
- Feeding the proposal depth re-rendered from the fused mesh made it worse in the initial pass, so it should keep reading raw depth.

### 10. Glass and mirrors

![Three top-down views of the same synthetic room. With opaque walls the fused surface follows the walls. With a glass wall, floor from outside is reconstructed beyond it. With a mirror, a second partial room appears behind the mirrored wall.](benchmarks/reconstruction/glass-and-mirror.png)

| Synthetic room, sensor depth | Completeness @ 5 cm | Surface outside the walls |
| --- | ---: | ---: |
| Glass wall | 73% | 17% |
| Mirror on one wall | 85% | 24% |

The same room with opaque walls has 0%. The free-space score stays at zero for both, because the false surface is behind a wall and not in front of it, so this needs the outline or a second view to detect. Both produce well-formed surface in the wrong place, so this is not something noise filtering will clean up. Boundary marks (contract v1.2) exist for this case and were not part of these runs. With floor and ceiling planes, `proposeRoom` still found the mirrored room's outline (area −0.1%) and was 4.8% short on the glass room. No real glass or mirror captures were tested.

### 11. Objects

Six objects from [Google Scanned Objects](https://app.gazebosim.org/GoogleResearch/fuel/collections/Scanned%20Objects%20by%20Google%20Research) (CC BY 4.0), rendered as 48 RGB-D views of the object on a table with a close-range depth error model. The table is removed by plane detection. Scores are against the scanned mesh.

| Object | F @ 5 mm, room settings (2 cm voxels) | F @ 5 mm, 3 mm voxels | Chamfer, 3 mm voxels | Bounding-box error, 3 mm voxels | Precision @ 5 mm of what Poisson closing adds |
| --- | ---: | ---: | ---: | ---: | ---: |
| Coffee mug | 0.57 | **0.98** | 1.8 mm | 3.9 mm | 0% |
| Toaster | 0.55 | **0.97** | 2.0 mm | 3.2 mm | 27% |
| Box of crayons | 0.42 | **1.00** | 0.6 mm | 3.6 mm | 100% |
| Sneaker | 0.54 | **1.00** | 1.0 mm | 4.2 mm | 12% |
| Salad plate | 0.09 | **0.82** | 2.5 mm | 3.8 mm | 0% |
| Lion figure | 0.42 | **1.00** | 0.8 mm | 3.6 mm | 100% |

- Objects need their own profile. At the room voxel size they are unusable; at 3 mm five of six are within a few millimetres, in seconds, with the same code.
- The plate, thin and close to the table plane, is the weak case.
- **Do not close meshes by default.** Poisson closing was right on two objects and almost entirely invented on others (the inside of the mug). It is available, labelled inferred.
- These are rendered views with exact poses and a depth error model. Nothing here shows what a phone's depth does at 40 cm.

### 12. Settings that trade cost for quality

**Keyframes**, small counts (mesh F @ 5 cm, same path, evenly thinned; 30 to 300 is in [section 14](#14-end-to-end-30-to-300-keyframes)):

| Keyframes | 10 | 15 | 20 | 30 | 40 | 60 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Home `48458489` | 0.80 | 0.91 | 0.94 | 0.96 | 0.97 | — |
| Synthetic room, full loop | 0.24 | 0.37 | 0.53 | 0.74 | 0.85 | 0.94 |

**Voxel size** (fusion only):

| Voxel | 1 cm | 2 cm | 3 cm | 5 cm |
| --- | ---: | ---: | ---: | ---: |
| Home `48458489`, mesh F @ 5 cm | 0.97 | 0.97 | 0.96 | 0.94 |
| Home `48458489`, triangles | 402k | 91k | 40k | 14k |
| Home `48458489`, CPU seconds, one core | 3.9 | 2.3 | 1.7 | 1.6 |
| Synthetic room, mesh F @ 5 cm | 0.70 | 0.94 | 0.93 | 0.92 |

2 cm is the right default for rooms. 1 cm quadruples the triangles for no real gain, and with 160 px depth it leaves holes.

**Simplification** (home `48458489`, 91k triangles before, 1024 px texture):

| Triangles | 80k | 40k | 20k | 10k | 5k | 2k |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| GLB size | 2.9 MB | 1.5 MB | 0.80 MB | 0.45 MB | 0.28 MB | 0.18 MB |
| Mesh F @ 5 cm | 0.966 | 0.965 | 0.965 | 0.964 | 0.964 | 0.963 |

Simplify aggressively: geometry scores barely move down to 5k triangles.

**PromptDA input size** (tuning home, 8 frames, MAE): 350 px 1.61 cm, 504 px 1.51 cm, 756 px 1.27 cm.

### 13. Texture resolution

The same mesh (20k triangles) baked at four atlas sizes, three runs each, three cores. Quality is measured against photos that were left out of the bake. The room's photos are 640 × 480 (home `48018367`, 120 keyframes); the object is the sneaker rendered at 1600 × 1200, so there is detail to keep.

| Atlas | Wall, median | cgroup peak RAM | GLB | Room PSNR / SSIM | Object PSNR / SSIM | Studio item library |
| ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 512 px | 6 s | 290 to 400 MB | 0.8 to 1.0 MB | 18.39 dB / 0.712 | 23.17 dB / 0.609 | accepted |
| **1024 px** | 8 to 10 s | 340 to 460 MB | 1.0 to 1.2 MB | 18.55 / 0.715 | 23.30 / 0.640 | accepted |
| 2048 px | 20 to 32 s | 700 to 900 MB | 1.4 to 1.7 MB | 18.58 / 0.717 | 23.31 / 0.646 | accepted |
| 4096 px | 75 to 112 s | 1.3 to 2.7 GB | 2.5 to 3.1 MB | 18.57 / 0.717 | 23.30 / 0.647 | **refused** (`invalid_item`, images are limited to 2048 px) |

Ranges are object to room. **1024 px.** Above it the time grows about tenfold and the held-out photos get no closer: at 20k triangles the error is in the geometry and in blending views, not in texel count. In the editor the atlas size made no difference that could be told apart from noise ([section 17](#17-in-spatial-studio)).

### 14. End to end, 30 to 300 keyframes

Complete workflows from keyframes on disk to a textured GLB (20k triangles, 1024 px) on the three held-out homes, three cores, the PyTorch-free image. For each home the keyframe sets are nested (the 30 are among the 60, which are among the 120, which are among the 300), every workflow gets the same frames, and every GLB is scored against the same laser reference. *Refinement* here is depth refinement; pose refinement is left out because it made results worse ([section 8](#8-camera-poses)).

**Wall time**, median of the three homes (range):

| Keyframes | iPad depth × 1.0174 | ARCore-like depth | + nearest fill, 4 px | + PromptDA INT8 in holes, 4 px |
| ---: | ---: | ---: | ---: | ---: |
| 30 | 7 s (6–9) | 5 s (5–6) | 6 s (6–8) | 13 s (13–14) |
| 60 | 10 s (8–14) | 10 s (9–11) | 13 s (10–16) | 24 s (18–31) |
| 120 | 16 s (15–41) | 27 s (19–31) | 23 s (18–41) | 86 s (45–94) |
| 300 | 34 s (31–44) | 34 s (32–41) | 45 s (32–46) | 104 s (86–112) |

**Mesh F @ 5 cm** of the exported GLB, mean of the three homes (precision / completeness):

| Keyframes | iPad depth × 1.0174 | ARCore-like depth | + nearest fill, 4 px | + PromptDA INT8 in holes, 4 px |
| ---: | ---: | ---: | ---: | ---: |
| 30 | 0.79 (97% / 67%) | 0.52 (97% / 35%) | 0.52 (97% / 36%) | 0.54 (97% / 37%) |
| 60 | **0.93** (96% / 90%) | 0.77 (97% / 64%) | 0.78 (96% / 66%) | 0.80 (96% / 69%) |
| 120 | 0.94 (94% / 94%) | 0.87 (96% / 81%) | 0.89 (95% / 83%) | 0.90 (94% / 86%) |
| 300 | 0.93 (92% / 94%) | **0.91** (94% / 88%) | 0.91 (92% / 91%) | 0.91 (91% / 92%) |

**Peak RAM** of the container (cgroup), highest of the three homes, and median CPU seconds:

| Keyframes | iPad depth × 1.0174 | ARCore-like depth | + nearest fill, 4 px | + PromptDA INT8 in holes, 4 px |
| ---: | ---: | ---: | ---: | ---: |
| 30 | 423 MB, 14 s | 300 MB, 11 s | 318 MB, 12 s | 373 MB, 28 s |
| 60 | 445 MB, 19 s | 376 MB, 24 s | 391 MB, 25 s | 434 MB, 57 s |
| 120 | 418 MB, 36 s | 397 MB, 46 s | 507 MB, 48 s | 583 MB, 152 s |
| 300 | 518 MB, 74 s | 458 MB, 84 s | 587 MB, 92 s | 836 MB, 266 s |

- Every configuration fits in under 1 GB, including 300 keyframes, the contract's maximum.
- **How many keyframes depends on the depth.** iPad-class depth is done at 60; more frames add time and slowly cost precision. ARCore-like depth keeps improving to 300, where it nearly catches up without any model.
- **More frames beat a model.** 300 keyframes of ARCore-like depth with no filling (0.91, 34 s) are better than 120 with PromptDA (0.90, 86 s), and at 300 PromptDA in the holes adds nothing over the nearest reading.
- Texture baking and export are the largest stage in every workflow without a model (26 to 30 s of the time at 300 keyframes).
- All 48 runs completed. One frame of one home has no usable iPad depth and is reported as skipped. The first pass of this table had 10 failures from the Open3D bug listed under [What failed](#what-failed); its raw results are kept as `keyframes-first-pass.jsonl`.

### 15. Isolated jobs, concurrency and cancellation

[`jobs.py`](../../tools/reconstruction-bench/jobs.py) runs one reconstruction per container, with the layout the model-import isolation gate established: no network, read-only root, uid 65534, no capabilities, only that job's input mounted read-only, the GLB returned over stdout under a size cap and renamed into place only when it is whole. All 19 checks passed on this VM.

| Check | Result |
| --- | --- |
| Three 40-keyframe jobs one after another / two at once / three at once on three cores | 27 s / 24 s / 20 s wall for the batch; each about 300 MB |
| Results of concurrent jobs against the same jobs alone | Same results |
| Production login page while jobs ran (same VM, jobs on cores 1 to 3, low CPU shares) | No failed requests. p95 89 ms idle, 126 ms with two jobs, 104 ms with three |
| Job exceeds its memory limit | Killed, nothing published, the job beside it finishes normally |
| Job exceeds its wall-time limit | Killed in 5.4 s at a 5 s limit, nothing published |
| Job writes more than the output cap, or exits 0 with a truncated GLB | Refused, nothing published |
| Cancel during the depth model / fusion / export | Container gone in 0.3 s / 4.8 s / 5.1 s, no files left |
| Runner process is killed | The container survives it; `jobs.py reap` removes it, and without a reap the in-container time limit ends it |

Not tested: a queue, fairness between users, more than three jobs, or jobs arriving during a production deploy.

### 16. Reading a capture bundle

[`capture.py`](../../tools/reconstruction-bench/bench/capture.py) reads a Spatial Capture Manifest V2 bundle and writes the normalised scene every step above takes as input. It verifies artifact hashes, refuses a keyframe with a reason (paused tracking, no pose, a scaled or mirrored pose, wrong image size, missing bytes and so on), keeps one tracking segment unless told otherwise, and carries the depth `kind` into provenance.

| Tested with | Result |
| --- | --- |
| Synthetic bundles from `to_bundle.py` | Poses and intrinsics come back, depth and confidence bit for bit, and fusion gives the same surface as the original scene |
| A bundle written by the Android app's own `ScanBundle.kt`, compiled and run on the JVM with synthetic frames ([fixture](../../tools/reconstruction-bench/bench/tests/fixtures/)) | Read, including floor and ceiling planes and device name; passes `packages/core`'s zod schemas |
| The same bundle, against `packages/core`'s `projectToKeyframe` | 320 sampled depth pixels agree, worst difference 0.0001 px |
| The repository's existing synthetic scan (`scripts/dev-synthetic-scan.ts`) | 5 keyframes read, 1 paused keyframe refused, correctly reported as having no depth |
| Malformed and hostile bundles (bad hashes, paths in place of hashes, foreign camera convention, too many keyframes) | Refused with a reason, unit tests |

This shows the reader agrees with the code that writes and the code that consumes the contract. It does not show that a real phone produces what the writer assumes.

### 17. In Spatial Studio

Checked against a disposable instance of the production editor image (`e46f7059`) with its own data volume. Production was not touched.

| Check | Result |
| --- | --- |
| GLB admitted to the workspace item library (`POST /api/workspace-items`) | Accepted, 201 |
| GLB as the mesh of a `scan` node, scene saved and read back | Stored bytes identical, scale 1 |
| Capture bundle (contract v2, 60 keyframes, 123 artifacts) attached as a second `scan` node | Accepted |
| Project opens in the editor | Loads, mesh renders textured ([screenshot](benchmarks/reconstruction/tum-desk-in-editor.png)) |
| Metric scale and up axis | Synthetic 5.2 × 2.6 × 3.8 m room exports as 5.206 × 2.604 × 3.807 m, Y up |
| Alignment with the capture frame | Median 1.5 mm, p95 7.5 mm, with the scan node's `position` set to the exporter's `scanOffsetM`. **Median 22 cm if that is left at zero.** |

The nine GLBs from sections 13 and 14 were then loaded in the editor itself (disposable instance, production image `e78160ce`, headless Chromium, three loads each):

| GLB | Item library | Renders in the editor | Median frame while orbiting |
| --- | --- | --- | ---: |
| Room, atlas 512 / 1024 / 2048 | accepted | yes, no errors | 450 / 500 / 580 ms |
| Object, atlas 512 / 1024 / 2048 | accepted | yes, no errors | 870 / 780 / 930 ms |
| Room and object, atlas 4096 | refused, 400 `invalid_item` | yes, as a scan node | 650 / 820 ms |
| Room with measured and inferred surface (two nodes) | accepted | yes, no errors | 1020 ms |

Rendering is in software on a shared CPU, so frame times are only good for comparing files within one run, and repeated loads of one file varied by about as much as the differences above. **No GPU or phone frame rate was measured.**

Not checked: the model-import pipeline that was still being wired up on this date, showing provenance as such in the editor's UI, turning a room proposal into walls through MCP, and rendering of the capture's point-cloud layer in headless Chromium.

## Reproduction check

After the report was written, the harness was run from a fresh clone and an empty data folder on this VM (commit `586d8d66`): downloads and checksums, image builds from the lockfiles, then `test`, `scenes`, `onnx`, `promptda`, `depth`, `mesh`, `holefill`, `int8`, `objects`, `sweeps`, `poses`, `rooms`, `jobs` and `core`.

| Compared with the committed results | Result |
| --- | --- |
| Depth error tables (sections 1 and 2) | Identical |
| Mesh scores (sections 1 and 2) | Identical to the digits reported |
| Hole filling, INT8, objects | Largest difference in any F score or precision: 0.002 |
| Room outline, 144 proposals | Identical |
| Job checks | All passed (the two that time a host service need `PROBE_URL`) |
| COLMAP | Same conclusions; registration counts vary between runs |
| Source and model pins, licences | All files match `checksums.sha256` when fetched at the pinned revisions. Each model repository declares Apache-2.0 at its pinned revision |

Not re-run in that pass: the timing tables (sections 6, 7, 13, 14), model screening, the editor measurements, RTAB-Map and the GGML rows. RTAB-Map and the GGML rows have commands in the harness README; the others have `run.sh` steps.

## What failed

Kept because each would cost the next person time.

| What | What happens | What to do |
| --- | --- | --- |
| RTAB-Map on a dataset folder it cannot write to | Exit code 0, every frame silently ignored, RMSE reported as 0 | Make the folder writable (it saves a calibration file there) and check the frame count |
| depth-anything.cpp with `--repeat` | Exit code 0, no depth map written | Only pass `--repeat` for timing |
| DA3 on PyTorch 2.16 | Import fails, `torch.jit.script` is gone | Identity shim (in `models.py`) |
| DA3 with two posed views | Umeyama alignment raises on a degenerate covariance | Use four or more views |
| lingbot-depth without xFormers | `AssertionError`, nested tensors need CUDA kernels | Run the list elements separately (in `models.py`) |
| MapAnything, default output masks | 2 to 8% of pixels survive on these scenes | `apply_mask=False, mask_edges=False` |
| MapAnything `depth_z` | Docstring says `(B, H, W, 1)`, code needs `(B, H, W)` | Pass `(B, H, W)` |
| Depth Anything V2 Small "metric, Hypersim" | +51% scale error on these homes | Do not treat as metric |
| TSDF with a neighbour-difference edge filter | Deletes floors and ceilings seen at a shallow angle | Test for jumps in inverse depth (`fuse.py --edges plane`) |
| TSDF with a minimum voxel weight of 2 or more | Large holes wherever a surface was seen once | Minimum weight 1 |
| GLB re-centred on its floor, attached at position 0 | Mesh is shifted against the capture, and looks fine on its own | Set the scan node `position` to `scanOffsetM` |
| Open3D 0.20 wheel on `python:3.12-slim` | `libidn2.so.0` not found | Install `libidn2-0` (in the Dockerfile) |
| ICL-NUIM download | About 75 KB/s from this VM | Dropped; not part of the results |
| Open3D TSDF, a frame with only a few valid depth pixels | `No block is touched in TSDF volume`, and the whole job fails. With hole filling this hit every home at 300 keyframes and two of three at 120, after all shorter runs had passed | Catch it per frame and count the frame (`too_little_depth`); regression tests in `test_provenance.py` |
| Open3D TSDF, default-sized block allocation | 1.7 GB resident for a 40-keyframe room | Allocate 2,000 blocks; the grid grows, the surface is identical |
| `docker kill` on a container whose stdout nobody is reading | The kill does not return, so cancelling a job that is writing its GLB deadlocks the runner | Keep draining stdout while the kill runs (`jobs.py`) |
| `import open3d` in a minimal image | Imports plotly, for a notebook viewer | Drop that import when building the image |

## Blocked and untested

| Case | State | Needs |
| --- | --- | --- |
| Real ARCore depth, on any phone | **Blocked**: no device in this session. All ARCore figures use our error model | The Android session |
| ARCore pose drift over a room, tracking loss, relocalisation | **Blocked** | The Android session |
| Device depth-range factor on Android | **Blocked** | Frames of a wall at taped distances, per device model |
| Flash, multiple cameras | **Out of scope** by decision | The device session |
| Room dimensions against a tape measure | **Blocked**: only synthetic rooms have known walls here | Measured rooms |
| Real glass and mirrors; boundary marks as a mitigation | Untested | Real captures, with and without marks |
| Object scans from a phone at close range | Untested; objects here are rendered | Device captures |
| Multi-room scans; combining tracking segments | Untested. The reader keeps one segment by default | Captures with relocalisation |
| Frame rate on a phone or a GPU | Untested; only software rendering was available | A device or a GPU browser |
| Any GPU engine or profile | Untested | A GPU worker |
| Job queue, admission of jobs into the product, provenance in the editor UI | Not built; this PR is a benchmark | A product decision after the device session |
| `.scanbundle` files (added to `main` the same day, see [RECONSTRUCTION.md](RECONSTRUCTION.md)) | Untested: `capture.py` reads an unpacked manifest v2 bundle, not the zip | A small adapter, and a measurement of how many keyframes fit its 16 MiB limit, given [section 14](#14-end-to-end-30-to-300-keyframes) |
| 4096 px textures in the item library | **Blocked by design**: admission limits images to 2048 px | Nothing; not recommended anyway |

## What the Android session needs to provide

A draft for the next session. **Nothing measured here requires a change to the capture contract**: every field below already exists in v2, and `capture.py` reads them.

Per scan:

1. RGB keyframes, unrotated, each with intrinsics for the stored size and its ARCore camera-to-world pose. Aim for full coverage of the walls.
2. **Raw** depth (uint16 mm), declared as raw, **and** confidence (uint8) for every keyframe that has them, unfiltered. Depth declared as smoothed is treated as inferred. Thresholds are a server-side decision.
3. `plane-set` with the floor plane **and the ceiling plane**. For L-shaped rooms a floor plane alone did worse than none.
4. Device manufacturer and model in the manifest metadata, because the depth factor is per device.
5. Tracking state and segments, so frames from different segments are not fused as one.

Per device model, once: a few frames square to a flat wall at 1, 2, 3 and 4 m, with the distance taken by tape or laser. That is enough to tell whether ARCore depth has a fixed range factor like the iPad's, or something worse.

Per test room, as ground truth: every wall length and the ceiling height by tape or laser, three scans of the same room, at least one room that is not a rectangle, and at least one with a large window and one with a mirror, scanned once with and once without boundary marks.

First thing to run on the result: `capture.py` on each bundle, and read its refusal reasons before looking at any mesh.

## Server

| | |
| --- | --- |
| CPU | AMD EPYC 9355P (Zen 5), 4 vCPU under KVM; AVX-512 including VNNI and BF16 |
| RAM | 16 GB, no swap |
| Disk | 193 GB; 565 MB/s write (fdatasync), 752 MB/s direct read |
| GPU | None. No CUDA, no `/dev/dri` |
| Containers | Docker 29.10.1, cgroup v2 |
| Production alongside | Editor and MCP containers, each capped at 2 CPU and 2 GB, about 55 to 75 MB each when idle; auto-deploys build on the same VM |

BF16 support matters: it is why PyTorch BF16 is 2.7 times faster than FP32 here. Do not carry that figure to another CPU.

## Candidates and licences

Versions actually run. Code and weights are licensed separately.

| Component | Version or pin | Code | Weights | Verdict here |
| --- | --- | --- | --- | --- |
| [Open3D](https://github.com/isl-org/Open3D) | `open3d-cpu` 0.20.0 | MIT | none | **Use** for fusion |
| [xatlas-python](https://github.com/mworchel/xatlas-python) | 0.0.11 | MIT | none | Use for UV unwrap |
| [fast-simplification](https://github.com/pyvista/fast-simplification) | 0.2.0 | MIT | none | Use for decimation |
| [PromptDA](https://github.com/DepthAnything/PromptDA) small | code `9161547`, weights `bdc8715` | Apache-2.0 | Apache-2.0 | **Optional**, for sparse depth |
| [ONNX Runtime](https://github.com/microsoft/onnxruntime) | 1.32.0 | MIT | n/a | Use if PromptDA ships |
| [OpenVINO](https://github.com/openvinotoolkit/openvino) | 2026.5.1 | Apache-2.0 | n/a | Fastest per frame, slow to load |
| [COLMAP](https://github.com/colmap/colmap) via pycolmap | 4.2.1 | BSD-3-Clause (check bundled libraries before shipping a binary) | none | Not for sparse room keyframes |
| [RTAB-Map](https://github.com/introlab/rtabmap) | 0.25.5, `introlab3it/rtabmap:24.04` | BSD-3-Clause | none | Keep for drift-correction research |
| [MapAnything](https://github.com/facebookresearch/map-anything) | code `b9e220c`, `map-anything-apache-v1` `59bcb2c` | Apache-2.0 | Apache-2.0 (the default checkpoint is non-commercial) | GPU candidate |
| [Depth Anything 3](https://github.com/ByteDance-Seed/Depth-Anything-3) | code `3d835ec` | Apache-2.0 | Small, Base, Metric-Large: Apache-2.0. Giant: CC BY-NC 4.0. Large-1.1: the README says CC BY-NC and the model card says Apache, so treat as non-commercial | Not useful here |
| [lingbot-depth](https://github.com/Robbyant/lingbot-depth) | code `f3a237e` | Apache-2.0 | Apache-2.0 | Too slow on CPU |
| [depth-anything.cpp](https://github.com/localai-org/depth-anything.cpp) | `14f7461` | MIT | Per model. DA3 Base and DA2 Small are Apache-2.0; DA2 Base and Large are non-commercial | Interesting runtime, wrong models for metric depth |

Looked at and not run:

| Candidate | Why not |
| --- | --- |
| [MoGe-2](https://github.com/microsoft/MoGe) | Weights relicensed to CC BY-NC-SA 4.0 on 2026-12-11 |
| [roomform](https://github.com/johnathanchiu/roomform) | Weights CC BY-NC 4.0; authors recommend a GPU beyond small scans |
| [SpatialLM](https://github.com/manycore-research/SpatialLM) | Non-commercial checkpoint, needs CUDA |
| [OpenMVS](https://github.com/cdcseacave/openMVS) | AGPL-3.0; dense MVS is not needed when depth is available |
| [nvblox](https://github.com/nvidia-isaac/nvblox), AliceVision depth maps | Need CUDA |
| [Brush](https://github.com/ArthurBrussee/brush) | Gaussian splats: a visual layer, needs a GPU to train, gives no measurable geometry |
| [rustmap](https://github.com/ngbcoder/rustmap) | Rust port of COLMAP at "Phase 0" (types and I/O only) |
| [lingbot-map](https://github.com/Robbyant/lingbot-map), PoissonRecon, VDBFusion, MVE, OpenMVG | Not reached; none is on the critical path once posed RGB-D plus TSDF works |

Datasets: TUM RGB-D is CC BY 4.0. Google Scanned Objects is CC BY 4.0; the six models are downloaded by `fetch.sh` and are not in this repository. ARKitScenes is under Apple's terms in its repository, which include non-commercial conditions; it was used for evaluation only and none of its images or depth is in this repository. Re-check both before any other use.

## What this does not show

- **No phone was involved.** iPad LiDAR depth is much better than ARCore depth, and the ARCore-like depth is a model of ours. Also, ARKit's `sceneDepth` is itself densified by Apple, so "measured" for those scans means "as the platform reported it". The rankings in sections 2 and 3 are the ones most likely to change with real captures.
- **Poses were given by the datasets**, or exact in rendered data.
- **Small samples.** Three held-out homes, one desk sequence, six objects, synthetic rooms. Differences of a few hundredths of F score are not meaningful.
- **One depth factor on one iPad sensor family.** That the factor transfers between these homes does not show that it exists, or is constant, on any Android phone.
- **Times are from a shared VM** with other workloads and hypervisor steal. They are good for ratios of two times or more.
- **Patched upstream code.** DA3 and lingbot-depth needed CPU shims; their numbers are for the patched versions.
