# Reconstruction benchmark

The harness behind [RECONSTRUCTION-BENCHMARK-RESULTS.md](../../docs/spatial-studio/RECONSTRUCTION-BENCHMARK-RESULTS.md). Nothing here is imported by the app or runs in production.

## Set up

Needs Linux x86_64, Docker, 4 cores, 8 GB of free RAM and about 25 GB of disk. No GPU. Bun is needed only for the `rooms` step and `studio.ts`.

```sh
cd tools/reconstruction-bench
export LAB=$HOME/recon-lab                      # data, weights and results live here, outside the repo
./fetch.sh                                      # references at pinned commits, datasets, weights, checksums
(cd env && docker build --target geometry -t recon-lab:base . \
        && docker build --target models   -t recon-lab:models .)
./lab.sh python /bench/selftest.py              # camera conventions, scaling and scoring; under a minute
```

Read the licence notes in the report before downloading. `env/freeze.txt` lists the package versions of the measured run.

## Reproduce the results

```sh
./run.sh scenes promptda depth     # depth tables
./run.sh mesh                      # mesh tables
./run.sh sfm                       # COLMAP table
./run.sh rooms                     # room proposal on the synthetic rooms
```

Scores should match the report: the depth tables were reproduced exactly from an empty `$LAB` (raw data and weights only), in under 5 minutes on the 4-core VM. Times depend on the machine.

## One scan to a GLB

```sh
./lab.sh python /bench/fuse.py /lab/scenes/ark_48018367 /lab/runs/room.ply --depth-scale 1.0174
./lab.sh python /bench/to_glb.py /lab/scenes/ark_48018367 /lab/runs/room.ply /lab/runs/room.glb --triangles 20000 --texture 1024
```

## What is in `bench/`

| Script | Does |
| --- | --- |
| `adapters.py`, `synthetic.py`, `degrade.py` | Make scenes: TUM and ARKitScenes, synthetic rooms, ARCore-like depth |
| `fuse.py`, `to_glb.py` | TSDF fusion; simplify, unwrap, bake and export a GLB |
| `models.py` | PromptDA, lingbot-depth, Depth Anything 3, MapAnything on CPU |
| `runtimes.py`, `ggml_run.py`, `pfm2npy.py` | ONNX Runtime and OpenVINO; depth-anything.cpp |
| `sfm.py`, `refine.py`, `poses.py` | COLMAP; ICP pose graph; trajectory scores |
| `evaluate.py`, `grid.py`, `measure.py` | Depth and mesh scores; timed sweeps; one measured run as one JSON line |
| `render_depth.py`, `merge_depth.py` | The fused-depth and hole-filling compositions |
| `to_bundle.py`, `baseline.ts` | Write a capture-contract v2 bundle; run `packages/core`'s room proposal on it |
| `studio.ts`, `shots.mjs` | Attach a result to a running Spatial Studio and screenshot it |
| `plan_view.py` | The glass and mirror figure |

Each script's docstring has its usage.

## Running things

`lab.sh COMMAND...` runs a command in a container with no network, pinned to cores and capped in memory. `$LAB` is mounted at `/lab`, `bench/` read-only at `/bench`.

| Variable | Default | |
| --- | --- | --- |
| `IMAGE` | `recon-lab:base` | `recon-lab:models` for anything that loads a network |
| `CORES` | `1-3` | cpuset; core 0 is left for other services on the host |
| `THREADS` | `3` | `OMP_NUM_THREADS` |
| `MEM` | `7g` | hard memory limit |

On a shared VM, check `steal_pct` and `other_cores` in `measure.py`'s output before trusting a wall time.

### Scene format

A scene is a folder with `scene.json`. Poses are OpenCV camera-to-world, row-major, in metres; depth is uint16 millimetres along the optical axis; pixel centres are integer indices. See `bench/scene.py`. `to_bundle.py` converts to the capture contract's OpenGL, Y-up convention.

### Engines outside the two images

depth-anything.cpp builds in any image with CMake and a C++17 compiler:

```sh
docker run --rm -v "$LAB/refs/depth-anything.cpp:/src" -w /src debian:trixie-slim sh -c '
  apt-get update && apt-get install -y cmake g++ ninja-build git python3 &&
  cmake -G Ninja -B build -DDA_BUILD_CLI=ON -DCMAKE_BUILD_TYPE=Release && cmake --build build'
```

`ggml_run.py` then needs an image with Python 3 and `libgomp1`.

RTAB-Map runs from its published image. It writes a calibration file into the dataset folder and, if it cannot, ignores every frame and still exits 0, so check that the folder is owned by the container user. It expects `rgb_sync/` and `depth_sync/` with matching timestamps as file names.

```sh
IMAGE=introlab3it/rtabmap:24.04 ./lab.sh rtabmap-rgbd_dataset --quiet \
  --output /lab/runs --output_name desk /lab/datasets/tum/rgbd_dataset_freiburg1_desk
```

### Into a running Spatial Studio

Use a disposable instance, not production. From the repository root, with packages installed and `packages/core` built:

```sh
STUDIO=http://127.0.0.1:4399 TOKEN=$PASCAL_SCENE_API_TOKEN \
  bun tools/reconstruction-bench/bench/studio.ts desk "$LAB/runs/glb/desk.glb" "$LAB/runs/bundles/tum_desk"
```

A capture bundle is one request per artifact, so raise `PASCAL_SCENE_API_RATE_LIMIT` on the disposable instance or wait out the 429s (the script does).
