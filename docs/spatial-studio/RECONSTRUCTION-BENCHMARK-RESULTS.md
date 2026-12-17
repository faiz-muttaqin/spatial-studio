# Reconstruction engines on the server: measured results

Measured 2026-12-17 on the production VM (4 vCPU, 16 GB RAM, no GPU), with public and synthetic data and no phone. This executes the server part of the plan in PR #45. It selects nothing for production: that waits for the Android session ([requirements below](#what-the-android-session-needs-to-provide)).

Harness and commands: [`tools/reconstruction-bench/`](../../tools/reconstruction-bench/README.md). Raw results: [`benchmarks/reconstruction/results/`](benchmarks/reconstruction/results/). Sample output: [`tum-desk-sample.glb`](benchmarks/reconstruction/tum-desk-sample.glb), made by this pipeline from TUM RGB-D `freiburg1_desk` (Sturm et al., CC BY 4.0).

## In short

- **A CPU-only pipeline works end to end.** Posed RGB-D keyframes, Open3D TSDF fusion, mesh simplification and texture baking produce a sub-1 MB GLB in about 11 seconds per room. It loads in Spatial Studio as a reference layer, in metres, aligned with the capture to a median of 1.5 mm. No model and no GPU are needed.
- **Calibrate the depth sensor before adding a neural network.** ARKit depth reads about 2% short in all four homes tested. One factor, fitted on one home and applied to the other three, cuts depth error from 2.44 to 1.56 cm, more than PromptDA does (1.76 cm), at no compute cost.
- **PromptDA-small earns its place only when depth is sparse.** On ARCore-like depth it does not make measured pixels more accurate (4.69 against 4.41 cm), but it fills holes: surface completeness rises from 61% to 82%, and precision falls from 99% to 87%. It should be optional, with filled surface marked as inferred.
- **Keep the phone's poses.** COLMAP registered 2 to 15 of 40 room keyframes without them and all 40 with them. A naive ICP pose-graph refinement made good poses worse.
- **Send floor and ceiling planes.** Spatial Studio's existing room proposal got 0 of 6 rectangular rooms right from depth alone and 6 of 6 with the floor height.
- **Glass and mirrors are not solved by any of this.** In synthetic rooms 21% of the fused surface ended up outside a room with a glass wall, and 28% behind the wall of a room with a mirror.
- **Large multi-view models do not fit this server.** MapAnything took about 20 s per frame and 4.7 GB of RAM, and was still less accurate than PromptDA-small on the same frames.

## Recommended profiles

| Profile | Pipeline | Use it for | Measured cost per room (40 keyframes, 3 cores) |
| --- | --- | --- | --- |
| **Lightweight**, CPU | device depth factor → Open3D TSDF, 2 cm → simplify to 20k triangles → xatlas + 1024 px texture → GLB | Phones with good depth. The default. | 11 s, 1.7 GB RAM, 0.9 MB GLB |
| **Balanced**, CPU | PromptDA-small (BF16) on each keyframe → the same fusion and export | Sparse or holey depth, when a complete-looking surface matters more than precision. Opt-in. | 26 s, 1.7 GB RAM, 1.0 MB GLB |
| **High quality**, GPU | Not measured. First candidates: MapAnything with intrinsics, poses and depth; a Gaussian splat (Brush) as a separate visual layer | Later, if a GPU worker exists | Unknown |

## Method

- **Data.** Four [ARKitScenes](https://github.com/apple/ARKitScenes) validation videos, each from a different home, 40 keyframes each (sharpest frame per time window). Reference depth is the dataset's laser-scanner depth, which no engine sees. One home (`48458489`) was used to choose parameters and to fit the depth factor; the tables below are the mean of the other three (`45261179`, `42898818`, `48018367`). TUM RGB-D `freiburg1_desk` is used for trajectories and the public sample. Synthetic rooms have exact walls, optional glass, mirror and pose drift.
- **ARCore-like depth** is made from the laser depth: 160 px wide, spatially correlated noise, 25% holes biased towards low-texture areas, rated confidence ([`degrade.py`](../../tools/reconstruction-bench/bench/degrade.py)). It is an assumed error model, not a phone recording.
- **Scores.** Depth error is against the laser depth with no scale or pose fit. Mesh scores compare points sampled on the mesh with points from the laser depth: precision is the share of reconstruction within the threshold of the reference, completeness the share of the reference within the threshold of the reconstruction, F their harmonic mean. Reconstructed surface more than 15 cm behind a reference surface is left out of precision (it cannot be told apart from unobserved space), which is why glass and mirrors are reported separately.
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
| PromptDA-small on every frame | 4.69 cm | 0.60 | **0.84** | **82%** | 87% | 1.15 cm |
| Fused depth, PromptDA only in its holes | — | **0.61** | 0.82 | 76% | 90% | 0.97 cm |
| *Laser depth (upper bound)* | | *0.88* | *0.95* | *92%* | *100%* | *0.53 cm* |

There is no free win here. The model buys completeness with precision. Filtering its input prompt by confidence did not help.

### 3. Other depth and geometry models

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

### 4. Runtime and quantisation for PromptDA-small

504 × 378 input, **one core**, 8 frames, median of three runs.

| Runtime | CPU seconds per frame | Model load | Depth MAE |
| --- | ---: | ---: | ---: |
| PyTorch FP32 | 1.31 | 5.3 s | 1.51 cm |
| PyTorch BF16 | 0.48 | 5.3 s | 1.52 cm |
| ONNX Runtime FP32 (100 MB) | 0.65 | 0.7 s | 1.51 cm |
| **ONNX Runtime INT8 (36 MB)** | **0.41** | **0.5 s** | 1.50 cm |
| OpenVINO FP32 | **0.31** | 12.9 s | 1.51 cm |
| OpenVINO, INT8 weights | 0.46 | 14.4 s | 1.51 cm |

For a worker that starts per job, ONNX Runtime INT8 is the best fit: no PyTorch, small, fast to load, no measurable loss.

### 5. Camera poses

COLMAP (pycolmap 4.2.1, CPU). "cm" is trajectory RMSE after a similarity fit; without poses the reconstruction has no metric scale.

| Input | Desk, 60 frames | Home `48018367`, 40 frames | Home `45261179`, 40 frames |
| --- | --- | --- | --- |
| RGB | 60/60 registered, 1.3 cm | 2/40 | 11/40 |
| RGB + intrinsics | 60/60, 0.7 cm | 8/40 | 11/40 |
| RGB + intrinsics, global mapper | 60/60, 0.7 cm | 8/40 | 15/40 |
| RGB + intrinsics + poses (triangulation only) | 60/60 | 40/40 | 40/40 |

COLMAP is excellent on a dense, textured desk and unusable as the pose source for sparse room keyframes.

**RTAB-Map** (RGB-D, its own odometry), all 554 frames of the desk sequence: trajectory RMSE 2.7, 2.7 and 3.2 cm over three runs, 3.7 cm with loop closure off (one run), about 30 CPU-seconds and 150 MB. A credible option for a later drift-correction step; not tested on top of ARCore poses.

**ICP + pose graph** (Open3D, [`refine.py`](../../tools/reconstruction-bench/bench/refine.py), untuned): do not enable.

| Given poses | Mesh F @ 5 cm before | after |
| --- | ---: | ---: |
| ARKit poses, home `48458489` | 0.97 | 0.89 |
| Exact poses, synthetic room | 0.94 | 0.42 |
| Poses with 25 cm drift, synthetic room | 0.76 | 0.59 |

### 6. Room outline with Spatial Studio's existing code

`proposeRoom` from `packages/core`, unmodified, on capture bundles (contract v2) of synthetic rooms. Six seeded rooms per shape; a room counts as right when its floor area is within 2%.

| Evidence in the bundle | Rectangle, 19.8 m² | L-shape, 22.7 m² |
| --- | ---: | ---: |
| Depth and poses only | 0 / 6 | 6 / 6 |
| + floor plane | 6 / 6 | 4 / 6 (two are 5% short) |
| + floor and ceiling planes | **6 / 6** | **6 / 6** |

The plane patches are 30 cm wide, so they give a height and nothing about where the walls are. Feeding the proposal depth re-rendered from the fused mesh made it worse, so it should keep reading raw depth.

### 7. Glass and mirrors

![Three top-down views of the same synthetic room. With opaque walls the fused surface follows the walls. With a glass wall, floor from outside is reconstructed beyond it. With a mirror, a second partial room appears behind the mirrored wall.](benchmarks/reconstruction/glass-and-mirror.png)

| Synthetic room, sensor depth | Completeness @ 5 cm | Surface outside the walls |
| --- | ---: | ---: |
| Glass wall | 73% | 21% |
| Mirror on one wall | 85% | 28% |

Both produce well-formed surface in the wrong place, so this is not something noise filtering will clean up. Boundary marks (contract v1.2) exist for this case and were not part of these runs. With floor and ceiling planes, `proposeRoom` still found the mirrored room's outline (area −0.1%) and was 4.8% short on the glass room. No real glass or mirror captures were tested.

### 8. Settings that trade cost for quality

**Keyframes** (mesh F @ 5 cm, same path, evenly thinned):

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

2 cm is the right default. 1 cm quadruples the triangles for no real gain, and with 160 px depth it leaves holes.

**Simplification** (home `48458489`, 91k triangles before, 1024 px texture):

| Triangles | 80k | 40k | 20k | 10k | 5k | 2k |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| GLB size | 2.9 MB | 1.5 MB | 0.80 MB | 0.45 MB | 0.28 MB | 0.18 MB |
| Mesh F @ 5 cm | 0.966 | 0.965 | 0.965 | 0.964 | 0.964 | 0.963 |

Simplify aggressively: geometry scores barely move down to 5k triangles. Texture resolution was not swept.

**PromptDA input size** (tuning home, 8 frames, MAE): 350 px 1.61 cm, 504 px 1.51 cm, 756 px 1.27 cm.

### 9. End to end, and the contract's largest scan

Three runs each, three cores, from keyframes on disk to a textured GLB (20k triangles, 1024 px), including texture baking:

| Profile, 40 keyframes | Wall time, median (range) | CPU time | Peak RAM | GLB |
| --- | ---: | ---: | ---: | ---: |
| Lightweight: iPad depth × 1.0174, home `48018367` | **11 s** (10.6 to 12.5) | 18 s | 1.7 GB | 0.87 MB |
| Balanced: ARCore-like depth + PromptDA-small BF16, same home | **26 s** (22.4 to 26.0) | 52 s | 1.7 GB | 0.97 MB |

The capture contract allows up to 300 keyframes per scan. Fusing 300 keyframes of the desk sequence took 8 s, with about the same peak memory (1.8 GB; one run, fusion only).

### 10. In Spatial Studio

Checked against a disposable instance of the production editor image (`e46f7059`) with its own data volume. Production was not touched.

| Check | Result |
| --- | --- |
| GLB admitted to the workspace item library (`POST /api/workspace-items`) | Accepted, 201 |
| GLB as the mesh of a `scan` node, scene saved and read back | Stored bytes identical, scale 1 |
| Capture bundle (contract v2, 60 keyframes, 123 artifacts) attached as a second `scan` node | Accepted |
| Project opens in the editor | Loads, mesh renders textured ([screenshot](benchmarks/reconstruction/tum-desk-in-editor.png)) |
| Metric scale and up axis | Synthetic 5.2 × 2.6 × 3.8 m room exports as 5.206 × 2.604 × 3.807 m, Y up |
| Alignment with the capture frame | Median 1.5 mm, p95 7.5 mm, with the scan node's `position` set to the exporter's `scanOffsetM`. **Median 22 cm if that is left at zero.** |

Not checked: the model-import pipeline that was still being wired up on this date, turning a room proposal into walls through MCP, and rendering of the capture's point-cloud layer in headless Chromium.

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

## What the Android session needs to provide

A draft for the next session. **Nothing measured here requires a change to the capture contract**: every field below already exists in v2.

Per scan:

1. RGB keyframes, unrotated, each with intrinsics for the stored size and its ARCore camera-to-world pose. Aim for full coverage of the walls; 30 to 60 keyframes per room was the useful range here.
2. Raw depth (uint16 mm) **and** confidence (uint8) for every keyframe that has them, unfiltered. Thresholds are a server-side decision.
3. `plane-set` with the floor plane, and the ceiling plane when ARCore finds one.
4. Device manufacturer and model in the manifest metadata, because the depth factor is per device.
5. Tracking state and segments, so frames from different segments are not fused as one.

Per device model, once: a few frames square to a flat wall at 1, 2, 3 and 4 m, with the distance taken by tape or laser. That is enough to tell whether ARCore depth has a fixed range factor like the iPad's, or something worse.

Per test room, as ground truth: every wall length and the ceiling height by tape or laser, three scans of the same room, and at least one room with a large window and one with a mirror, scanned once with and once without boundary marks.

Output of the server, for whatever consumes it next: GLB in metres, Y up, with `scanOffsetM`; engine, versions and parameters recorded; surface that a model filled in marked as inferred and never merged silently with measured surface.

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

Datasets: TUM RGB-D is CC BY 4.0. ARKitScenes is under Apple's terms in its repository, which include non-commercial conditions; it was used for evaluation only and none of its images or depth is in this repository. Re-check both before any other use.

## What this does not show

- **No phone was involved.** iPad LiDAR depth is much better than ARCore depth, and the ARCore-like depth is a model of ours. The ranking in section 2 is the one most likely to change with real captures.
- **Poses were given by the datasets.** ARCore drift over a real room, and recovery from tracking loss, are untested.
- **Small sample.** Three held-out homes, one desk sequence, synthetic rooms. Differences of a few hundredths of F score are not meaningful.
- **One depth factor on one iPad sensor family.** That the factor transfers between these homes does not show that it exists, or is constant, on any Android phone.
- **Not measured:** GPU profiles, texture quality beyond a visual check, object-specific reconstruction, semantic segmentation, real glass or mirrors, multi-room scans, concurrent jobs.
- **Patched upstream code.** DA3 and lingbot-depth needed CPU shims; their numbers are for the patched versions.
