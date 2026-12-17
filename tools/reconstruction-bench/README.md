# Reconstruction benchmark

The harness behind [RECONSTRUCTION-BENCHMARK-RESULTS.md](../../docs/spatial-studio/RECONSTRUCTION-BENCHMARK-RESULTS.md). Nothing here is imported by the app or runs in production.

## Reproduce from a clean workspace

Needs Linux x86_64, Docker, 4 cores, 8 GB of free RAM and about 30 GB of disk. No GPU. Bun and the repository's packages are needed only for the `core`, `rooms` and `viewer` steps. Read the licence notes in the report before downloading.

```sh
cd tools/reconstruction-bench
export LAB=$HOME/recon-lab        # data, weights and results live here, outside the repo
./fetch.sh                        # references at pinned commits, datasets, weights at pinned revisions, checksums
./run.sh build test               # three images from hashed lockfiles, then the unit tests
./run.sh scenes onnx promptda     # inputs that the steps below share
```

What is pinned: reference repositories by commit, weights by Hugging Face revision, objects by dataset version, every downloaded file by SHA-256 (`checksums.sha256`), base images by digest and Python packages by hash (`env/*.lock`). Apt packages inside the images come from Debian trixie at build time and are not pinned.

## Which command makes which table

Raw output lands in `$LAB/results/`. Scores should match the report; times depend on the machine, and the steps marked *idle* should have it to themselves.

| Report section | Command | Output |
| --- | --- | --- |
| 1, 2. Depth error | `./run.sh depth` | `held-out-depth.jsonl` |
| 1, 2. Mesh scores | `./run.sh mesh` | `held-out-mesh.jsonl` |
| 3. Hole filling | `./run.sh holefill` | `holefill-tuning.jsonl`, `holefill-held-out.jsonl` |
| 4. Provenance | `./run.sh test` | unit tests |
| 5. Depth and geometry models | `./run.sh screening`; GGML rows: see below | `screening.jsonl` |
| 6. Runtimes, one core | `./run.sh runtimes` | `runtimes.jsonl` |
| 6. INT8 on held-out homes | `./run.sh int8` | `int8.jsonl` |
| 7. Runtime image (*idle*) | `./run.sh env` | `environment.jsonl` |
| 8. Camera poses | `./run.sh poses`; RTAB-Map: see below | `poses.jsonl` |
| 9. Room outline | `./run.sh rooms` | `rooms.jsonl` |
| 10, 12. Glass, mirror, keyframes, voxel, simplification | `./run.sh sweeps` | `sweeps.jsonl` |
| 11. Objects | `./run.sh objects` | `objects.jsonl` |
| 13. Texture resolution (*idle*, after `e2e`) | `./run.sh texture` | `texture.jsonl` |
| 14. 30 to 300 keyframes (*idle*, about 75 minutes) | `./run.sh e2e` | `keyframes.jsonl` |
| 15. Jobs, concurrency, cancellation | `./run.sh jobs`; with `PROBE_URL=http://...` it also times a service on the host while jobs run | `jobs.jsonl` |
| 16. Capture reader | `./run.sh test core` | unit tests, differential check |
| 17. In Spatial Studio | `STUDIO_IMAGE=... CHROMIUM=... ./run.sh viewer` | `viewer.jsonl` |

`run.sh` without arguments lists what each step needs.

## One scan to a GLB

From a capture bundle (contract v2), or from any normalised scene:

```sh
./lab.sh python /bench/capture.py /lab/path/to/bundle /lab/scenes/my-room     # refusals are printed with reasons
./lab.sh python /bench/fuse.py /lab/scenes/my-room /lab/runs/room.ply
./lab.sh python /bench/to_glb.py /lab/scenes/my-room /lab/runs/room.ply /lab/runs/room.glb --triangles 20000 --texture 1024
```

Or the whole thing in one process, as the job runner does: `pipeline.py SCENE OUT.glb`, and `./jobs.py run SCENE OUT.glb` for the isolated version.

## What is in `bench/`

| Script | Does |
| --- | --- |
| `capture.py` | Read a Spatial Capture Manifest V2 bundle into a scene |
| `adapters.py`, `synthetic.py`, `degrade.py` | Make scenes: TUM and ARKitScenes, synthetic rooms, ARCore-like depth |
| `fuse.py`, `holefill.py`, `to_glb.py`, `pipeline.py` | TSDF fusion; hole filling; simplify, unwrap, bake and export; all of it in one |
| `provenance.py`, `glb.py` | Measured, inferred and unknown labels; a small GLB writer |
| `models.py`, `onnx_depth.py` | PromptDA, lingbot-depth, Depth Anything 3, MapAnything on PyTorch; PromptDA on ONNX Runtime |
| `runtimes.py`, `ggml_run.py`, `pfm2npy.py` | ONNX export and runtime comparison; depth-anything.cpp |
| `sfm.py`, `refine.py`, `poses.py` | COLMAP; ICP pose graph; trajectory scores |
| `evaluate.py`, `rooms.py`, `grid.py`, `measure.py` | Depth and mesh scores; room-outline scores; timed sweeps; one measured run as one JSON line |
| `study_*.py`, `room_study.py`, `objects.py`, `texture_study.py`, `e2e_scans.py` | One experiment each, called by `run.sh` |
| `to_bundle.py`, `baseline.ts` | Write a capture bundle; run `packages/core`'s room proposal on it |
| `studio.ts`, `viewer.mjs` | Attach a result to a disposable Spatial Studio; measure it in the editor |
| `plan_view.py` | The glass and mirror figure |
| `tests/` | Unit tests, the Android-written fixture and the check against `packages/core` |

Each script's docstring has its usage.

## Running things

`lab.sh COMMAND...` runs a command in a container with no network, pinned to cores and capped in memory. `$LAB` is mounted at `/lab`, `bench/` read-only at `/bench`.

| Variable | Default | |
| --- | --- | --- |
| `IMAGE` | `recon-lab:base` | `recon-lab:models` for PyTorch, `recon-lab:light` for the runtime image |
| `CORES` | `1-3` | cpuset; core 0 is left for other services on the host |
| `THREADS` | `3` | `OMP_NUM_THREADS` |
| `MEM` | `7g` | hard memory limit |

On a shared VM, check `steal_pct` and `other_cores` in `measure.py`'s output before trusting a wall time.

### Scene format

A scene is a folder with `scene.json`. Poses are OpenCV camera-to-world, row-major, in metres; depth is uint16 millimetres along the optical axis; pixel centres are integer indices. See `bench/scene.py`. `capture.py` and `to_bundle.py` convert from and to the capture contract's OpenGL, Y-up convention.

### Engines outside the images

These two have no `run.sh` step.

depth-anything.cpp builds in any image with CMake and a C++17 compiler:

```sh
docker run --rm -v "$LAB/refs/depth-anything.cpp:/src" -w /src debian:trixie-slim sh -c '
  apt-get update && apt-get install -y cmake g++ ninja-build git python3 &&
  cmake -G Ninja -B build -DDA_BUILD_CLI=ON -DCMAKE_BUILD_TYPE=Release && cmake --build build'
```

`ggml_run.py` then needs an image with Python 3 and `libgomp1`; `pfm2npy.py` converts its output for `evaluate.py`.

RTAB-Map runs from its published image. It writes a calibration file into the dataset folder and, if it cannot, ignores every frame and still exits 0, so check that the folder is owned by the container user. It expects `rgb_sync/` and `depth_sync/` with matching timestamps as file names.

```sh
IMAGE=introlab3it/rtabmap:24.04 ./lab.sh rtabmap-rgbd_dataset --quiet \
  --output /lab/runs --output_name desk /lab/datasets/tum/rgbd_dataset_freiburg1_desk
```
