# Reproducing the follow-up measurements

See [MODEL-IMPORT-BENCHMARK-FOLLOWUP.md](../../../MODEL-IMPORT-BENCHMARK-FOLLOWUP.md) for the
results and analysis. This directory holds the harness: `env/` (Dockerfiles and the C/C++ sources
they build), `scripts/` (every Python/JS runner, versioned so it belongs in Git), `fixtures/`
(generators, plus small reference specs and a few renders whose provenance is listed under
"Fixture provenance and licenses" below), and `results/*.jsonl` (every raw trial this report
cites, one JSON object per line, failures included).

Everything ran on a disposable work directory (`$W` below) with this layout, never under the
repository itself:

```
$W/fixtures/dwg/libredwg-test-data/   LibreDWG test-data checked out at bb17971e1952e9defc923abb54803447d0555d1f
$W/fixtures/blend-original/           the first report's seven .blend fixtures (copied out before they were deleted)
$W/fixtures/blend-followup/           fixtures/make_blend_fixtures.py's output
$W/fixtures/glb/                      Blender-exported inputs for the optimizer suite, plus Avocado.glb/BoomBox.glb
$W/fixtures/step/                     env/occt_convert.cpp fixtures' output
$W/fixtures/probes/                   scripts/make_probe_glbs.mjs's output
$W/fixtures/bin/                      measure, dwg-to-gltf (dwg-rs), dwgread/dwg2dxf, gltfpack-native
$W/src/opencadstudio-build/           a clean export of OpenCADStudio + Solidcore at the commits below
$W/src/acadrust-build/                a clean export of acadrust 0.6.9 plus examples/parse_only.rs
$W/cargo-home*/                       CARGO_HOME, fetched online once, every build offline after
$W/out/bench/<suite>/<case>/first/    the kept output of each case's first trial (later trials are measured then deleted)
```

No step in any script reaches the network except the one-time `cargo fetch` / `npm ci` /
`docker build` dependency-resolution calls named below; every timed trial runs with
`--network none`.

## Pinned images

| Image | Digest |
| --- | --- |
| `rust:1.99-trixie` | `rust@sha256:8a4e90c7946b74626488b1446f712c0fe0ed1a596cbd3d871684bc9c5433ae07` |
| `debian:trixie-slim` | `debian@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0` |
| `python:3.13-slim-trixie` | `python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7` |
| `node:22-trixie-slim` | `node@sha256:8aab0e10f343ab58893adc2250a47ec2bd1d3bf0d255e2d971a3045abbaea4e1` (same base as the production editor image, `NODE_VERSION=22.23.4`) |
| `spatial-import-eval:numpy` | the prior report's Ubuntu 26.04 + Blender 5.0.1 + `python3-numpy` image, reused unchanged |

Built from these with the Dockerfiles in `env/`: `spatial-import-followup:occt` (OCCT 7.8.1 + the
converter in `env/occt_convert.cpp`), `:libredwg` (native `dwgread`/`dwg2dxf`), `:freecad`
(FreeCAD 1.0.0), `:assimp` (`assimp-utils` 5.4.3), `:analysis` (ezdxf/numpy/scipy/trimesh/rtree,
pinned in `env/analysis-requirements.txt`), `:gltf` (glTF-Transform/gltfpack/meshoptimizer/draco/validator,
pinned in `env/gltf/package-lock.json`), `:browser` (headless Chromium + three.js 0.187.0, pinned
in `env/browser/package-lock.json`). Debian package versions: `libocct-*-7.8` `7.8.1+dfsg1-3`,
`freecad` `1.0.0+dfsg-8+deb13u3`, `assimp-utils` `5.4.3+ds-2`.

## Pinned source revisions

| Project | Revision |
| --- | --- |
| OpenCADStudio | `f9597f3d6770a0ccaa9002fbb8af7eb44a57d07a` |
| its `opencaddocument` dependency | `5e058c456f37947a56102e317dd3048789b7bce7` |
| its `opencadgraph` dependency | `5e4dc20c50d1280bed312598fb757ecf71513b54` |
| Solidcore (`solidcore*` crates) | `f607981467a73a0d2858946322e35db7d9c547e5` |
| acadrust | crates.io `0.6.9` (`sha256:a0dcab7f550953dff02252a0b941a47918142097d50071311135253f0c5fd84f`), repo rev `a250a04e55413ada173b854286eb86e6812d3a50` |
| LibreDWG | `bb17971e1952e9defc923abb54803447d0555d1f` (unchanged from the prior report) |
| dwg-rs | `5f840b07d4bbffd35f6949aa8022c6e4a80c20e1` (unchanged) |
| gltfpack native (KTX2 cases only; the npm build has no BasisU) | release `v1.3`, `gltfpack-ubuntu.zip` `sha256:0666d9dc40d60fe5b9a45f3fc24f8e6ca87112974bd5de9ca57152aa13d06017`, extracted binary `sha256:595441045457bf3d069ec14fa807b1034d324db003bd66ac6377977cc11e7da3` |
| `@gltf-transform/{cli,core,extensions,functions}`, `draco3dgltf`, `gltfpack`, `gltf-validator`, `meshoptimizer`, `three` | `4.5.1`, `1.5.9`, `1.3.0`, `2.0.0-dev.3.10`, `1.3.0`, `0.187.0` — all in `env/gltf/package.json` / `env/browser/package.json`, locked in the adjacent `package-lock.json` |
| Khronos sample assets (`Avocado.glb`, `BoomBox.glb`) | `6927e3f720516e33929f0361d564a2c075f4b3d2`, CC0-1.0 (same commit OBJECTS.md's own reference test uses) |

## Building the candidates

Both Rust builds needed non-default profile settings to fit a capped container (§1.2 of the
report); `cargo fetch` runs once with network, the real build never does:

```sh
# OpenCADStudio (also builds Solidcore as a dependency)
git clone --depth 1 -b f9597f3d6770a0ccaa9002fbb8af7eb44a57d07a \
  https://github.com/HakanSeven12/OpenCADStudio "$W/src/opencadstudio-build"
docker run --rm -v "$W/src/opencadstudio-build:/src" -v "$W/cargo-home:/cargo" \
  -e CARGO_HOME=/cargo -w /src rust:1.99-trixie cargo fetch --locked
docker run --rm --network none --user 65534:65534 --cpus 2 --memory 10g \
  -e CARGO_HOME=/cargo -e CARGO_PROFILE_RELEASE_LTO=false -e CARGO_PROFILE_RELEASE_CODEGEN_UNITS=64 \
  -v "$W/src/opencadstudio-build:/src" -v "$W/cargo-home:/cargo" -w /src rust:1.99-trixie \
  cargo build --release --locked --offline -j 1 --bin OpenCADStudio
# binary: $W/src/opencadstudio-build/target/release/OpenCADStudio (~105 min on 2 vCPU)

# acadrust (crates.io source + examples/parse_only.rs, a parser-only harness added for this report)
# ... fetch acadrust-0.6.9.crate from static.crates.io, extract, copy env/acadrust_parse_only.rs
#     to examples/parse_only.rs, append its [[example]] block to Cargo.toml, then:
docker run --rm --network none --user 65534:65534 --cpus 1 --memory 2500m \
  -e CARGO_HOME=/cargo -e CARGO_PROFILE_RELEASE_LTO=false -e CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16 \
  -v "$W/src/acadrust-build:/src" -v "$W/cargo-home-acadrust:/cargo" -w /src rust:1.99-trixie \
  cargo build --release --locked --offline -j 1 --features export \
  --example dwg2glb --example solidtoglb --example parse_only
```

## Running the suites

```sh
# Fixtures (once)
blender -b --factory-startup -Y --python-exit-code 1 \
  --python fixtures/make_blend_fixtures.py -- "$W/fixtures/blend-followup"
docker run --rm -v env:/env -v "$W/fixtures/step:/out" spatial-import-followup:occt \
  occt_convert fixtures /out
node scripts/make_probe_glbs.mjs boundary "$W/fixtures/probes"
node scripts/make_probe_glbs.mjs tiers "$W/fixtures/probes" 16 32 64 128 256

# Ground truth (needed before scoring)
docker run --rm --network none ... spatial-import-followup:analysis \
  python3 -B scripts/acis_truth.py "$W/out/truth" <every .dxf under fixtures/dwg/.../2000,2018,example_*>

# Benchmarks (each suite: every case, every repeated trial, in a fresh container)
python3 scripts/bench.py dwg      "$W" "$W/out/bench-dwg.jsonl"
python3 scripts/bench.py step     "$W" "$W/out/bench-step.jsonl"
python3 scripts/bench.py blender  "$W" "$W/out/bench-blender.jsonl"
python3 scripts/bench.py optimize "$W" "$W/out/bench-optimize.jsonl"

# Second pass (MODEL-IMPORT-BENCHMARK-FOLLOWUP.md §8): acadrust's by-entity assembly API,
# a nested-block DXF fixture, an XREF corpus scan, and two Blender library/visibility fixtures.
# Add env/acadrust_assembly_glb.rs as an [[example]] in the acadrust checkout's Cargo.toml, then:
cargo build --release --locked --offline --features export --example assembly_glb
docker run --rm ... <acadrust-build>/target/release/examples/assembly_glb \
  <input.dwg-or-dxf> <output.glb>
python3 fixtures/make_nested_blocks.py   # writes fixtures/references/nested-blocks.dxf (ezdxf)
blender -b --factory-startup -Y --python-exit-code 1 \
  --python fixtures/blender_gap_fixtures.py -- "$W/fixtures/blender-gap"

# Fidelity scoring (needs the suites' first-trial outputs and the ground truth above)
python3 scripts/score_dwg.py  "$W" "$W/out/dwg-fidelity.jsonl"
python3 scripts/score_step.py "$W" "$W/out/step-fidelity.jsonl"

# Corpus-wide coverage (all 144 DWG/DXF files, one pass)
docker run --rm --network none ... spatial-import-followup:analysis \
  python3 -B scripts/corpus_dwg.py > "$W/out/dwg-corpus.jsonl"

# Asset-size and browser-load experiments (each derives and discards its own throwaway editor
# image; the real spatial-studio-editor-1 / spatial-studio-mcp-1 containers are never touched)
python3 scripts/limits.py server  "$W" "$W/out/limits-server.jsonl"
python3 scripts/limits.py browser "$W" "$W/out/limits-browser.jsonl"
```

`scripts/bench.py` wraps every trial in `$W/fixtures/bin/measure` (`env/measure.c`, built with
`gcc -O2 -static`), which reports wall time, user/sys CPU time, `getrusage(RUSAGE_CHILDREN).ru_maxrss`
and the container's own `/sys/fs/cgroup/memory.peak`, and enforces the case's timeout itself (so a
hang cannot run past Docker's own `--rm` cleanup). Every container in every suite runs with
`--network none --read-only --cap-drop ALL --security-opt no-new-privileges --user 65534:65534`
and an explicit `--cpus`/`--memory`/`--pids-limit`. Default repetition is 5 trials (3 for the
largest DWG/STEP fixtures, to bound total run time); a case that fails or times out on its first
trial is not repeated.

## What is not committed, and why

Built binaries (`OpenCADStudio`, `dwg2glb`, `dwgread`/`dwg2dxf`, `measure`, `gltfpack-native`),
the full LibreDWG test-data checkout, the generated 4K-texture and 1M-triangle `.blend`/`.glb`
fixtures, the generated STEP fixtures and the 144-file DWG corpus are **regenerable from the pinned
commits, digests and generator scripts above; they are not in Git.** Regenerable does not mean
byte-identical: OCCT's STEP writer embeds a timestamp, Blender and Docker builds are not
bit-reproducible here, and acadrust's own output is not byte-stable on some inputs (see
MODEL-IMPORT-BENCHMARK-FOLLOWUP.md §1.6). Nothing in this research verified byte-identical
rebuilds of any binary or fixture, and none should be assumed.

Nothing derived from a third-party drawing is committed except aggregate facts about it (file
names, hashes, entity counts, timings, scores). The ground-truth reference meshes that
`scripts/acis_truth.py` derives from the corpus drawings, and renders of corpus-derived output,
are produced at run time under `$W/out/` and were removed from Git because the drawings' own
licenses could not be established (below).

## Fixture provenance and licenses

| Committed artifact | Origin | Status |
| --- | --- | --- |
| `fixtures/references/*.json` (reference specs), `fixtures/references/nested-blocks.dxf`, `fixtures/make_*.py`, `fixtures/blender_gap_fixtures.py`, everything under `scripts/` and `env/` | Written for this research | Same license as the repository |
| `results/renders/sphere-occt-*.png`, `dense-*.png` | Rendered from geometry generated here (an analytic sphere via OCCT; a UV sphere via Blender) | Original work; no third-party input |
| `results/renders/boombox-*.png` | Rendered from Khronos glTF-Sample-Assets `BoomBox` at `6927e3f720516e33929f0361d564a2c075f4b3d2` | CC0-1.0 per that repository's `REUSE.toml` (the same assets OBJECTS.md's reference test already uses) |
| `results/*.jsonl`, `results/*.json` | Measurements; they name corpus files and record their hashes, sizes and entity counts | Facts about third-party files, not copies of them |
| LibreDWG `test/test-data` (not committed) | `LibreDWG/libredwg` at `bb17971e1952e9defc923abb54803447d0555d1f` | The repository is GPL-3.0-or-later (`COPYING`). **No per-file license or provenance statement exists for the test drawings**, and they are visibly of mixed origin (for example a third-party product drawing, `ATMOS-DC22S.dwg`). Treat them as research inputs to fetch and use locally, not as redistributable fixtures |
| Removed from Git: 16 `fixtures/references/*.obj` meshes and 3 `results/renders/cone-*.png` | Derived from `TS1.dwg`, `Cone.dwg` and `example_*.dwg` | Removed because redistribution rights are unverified. The geometry is a handful of primitive solids, so the practical risk is low, but "low" is not "cleared". Regenerate with `scripts/acis_truth.py` |
| Khronos `Avocado.glb`, `BoomBox.glb`, Blender legacy fixtures from Assimp's test corpus | Fetched locally | Not committed. Khronos samples are CC0-1.0; the Assimp BLEND fixtures are test data in a BSD-3-Clause repository and were not redistributed here |

## Dependency licenses (from the committed lockfiles and `cargo metadata`, not from memory)

| Component | Result |
| --- | --- |
| `env/gltf/package-lock.json` (203 packages) | 155 MIT, 16 Apache-2.0, 10 ISC, 5 BlueOak-1.0.0, 1 each BSD-3-Clause/BSD-2-Clause/0BSD, and **14 `@img/sharp-*` packages that are LGPL-3.0-or-later (or Apache-2.0 AND LGPL-3.0-or-later)**. They are optional native dependencies of `sharp`, which `@gltf-transform/cli` and `ndarray-pixels` (a dependency of `@gltf-transform/functions`) both require. Only the platform's own binary is installed (`@img/sharp-libvips-linux-x64` here) |
| `env/browser/package-lock.json` | `playwright-core` Apache-2.0, `three` MIT |
| acadrust 0.6.9, normal and build dependencies for Linux with the `export` feature (127 crates) | acadrust itself MPL-2.0; every other crate is permissive (MIT, Apache-2.0, BSD-2/3-Clause, ISC, Zlib, Unlicense, 0BSD, BSL-1.0, plus Unicode-3.0 data in `unicode-ident`). No GPL, LGPL or AGPL anywhere in the graph |
| OCCT 7.8.1 (Debian `libocct-*-7.8`) | LGPL-2.1 with an exception allowing embedding of header files, per the package's `copyright` file |
| OpenCADStudio at `f9597f3d` | GPL-3.0-or-later; its transitive crates were not re-audited, so the application-level GPL governs anything built from it |
| Blender 5.0.1 | GPL-3.0-or-later (not re-verified in this pass) |

Redistribution obligations arise only if an image or binary containing a component is
published. This fork builds on its own VM and the upstream release workflow is not used, so none
arises today; if images are ever published, the sharp/libvips (LGPL-3.0), OCCT (LGPL-2.1),
OpenCADStudio (GPL-3.0) and Blender (GPL-3.0) rows each need their own review first.
