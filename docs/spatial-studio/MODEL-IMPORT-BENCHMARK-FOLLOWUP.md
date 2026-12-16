# Model import follow-up: DWG solids, STEP, Blender, asset limits, optimizers

Measured 2026-12-16 on the Spatial Studio VM, x86-64 AMD EPYC 9355P, 4 vCPU / 16 GiB host. Every
timed trial ran in a fresh container with no network, a read-only root filesystem, dropped
capabilities, a nonroot user and explicit CPU/memory/pids/time limits, built from a static
`measure` wrapper (`benchmarks/model-import/followup/env/measure.c`) that reports wall time, CPU
time, `getrusage` peak RSS and the container's own `memory.peak`. This continues
[MODEL-IMPORT-BENCHMARK-NEXT.md](MODEL-IMPORT-BENCHMARK-NEXT.md) on `research/model-import-evaluation`
(PR #33). It does not touch production: the running `spatial-studio-editor-1` / `spatial-studio-mcp-1`
containers were never stopped or modified, and `/api/health` and `/mcp` were rechecked healthy after
every experiment below. All candidates and tools are pinned by commit, tag or lockfile; see
[`benchmarks/model-import/followup/README.md`](benchmarks/model-import/followup/README.md) for exact
build and run commands, `benchmarks/model-import/followup/results/*.jsonl` for every raw trial
(one JSON object per run, including failures), and
`benchmarks/model-import/followup/fixtures/references/*.json` + `.obj` for the independent ground
truth used to score fidelity (never produced by a candidate under test).

Reused as baselines without rerunning: the existing Blender 5.0.1, dwg-rs and LibreDWG-WASM numbers
in [MODEL-IMPORT-BENCHMARK.md](MODEL-IMPORT-BENCHMARK.md). New measurements below use the same
LibreDWG test-data corpus at `bb17971e1952e9defc923abb54803447d0555d1f` and the same resource
discipline.

## Scope actually completed vs. proposed

| Priority | Item from NEXT.md | Status |
| --- | --- | --- |
| P0 | Blender baseline | Reused, not rerun (unchanged since the prior report) |
| P0 | OpenCADStudio DWG→STL/STEP | **Done.** Built from source; headless export verified on real DWG solids |
| P0 | OpenCascade OCCT STEP→GLB | **Done.** Built a dedicated converter; tolerance sweep measured |
| P0 | dwg-rs / LibreDWG baselines | Reused structural counts; **re-scored for fidelity** here (new) |
| P1 | acadrust + Solidcore DWG→solid | **Partially done.** acadrust built and benchmarked directly; Solidcore evaluated only as acadrust's/OpenCADStudio's dependency, not standalone (see below) |
| P1 | Native LibreDWG, ezdxf, FreeCAD | **Done.** LibreDWG native built; ezdxf used as the ACIS ground-truth reader; FreeCAD STEP path measured |
| P1 | @arcue/blend, Assimp | **Done** |
| P1 | glTF Transform, meshoptimizer/gltfpack | **Done** |
| P2 | Basis Universal/KTX2, Draco | **Done**, as part of the optimizer suite |
| Optional | Spatial 3D InterOp, HOOPS, ODA, CAD Exchanger | **Not evaluated.** No lawful evaluation access was already available; no purchase or external upload was made, per instructions |

Not run, explicitly: concurrent-load testing of the running production deployment (all load
experiments ran against disposable, offline, resource-capped copies of the editor image); any
change to production limits, dependencies or code.

## 1. DWG → 3D solid: candidate comparison

### 1.1 What each candidate actually is

| Candidate | What it does for a DWG 3D solid | License | Source pinned |
| --- | --- | --- | --- |
| **acadrust** 0.6.9 | Pure-Rust DWG/DXF reader + its own `io::export::gltf` writer. Tessellates ACIS solids itself (`render::compile`) using a declared chord tolerance; writes GLB directly. No STEP output. | MPL-2.0 (file-level copyleft; modifying an MPL file requires sharing that file's changes, the rest of the app is unaffected) | `hakanaktt/acadrust` rev `a250a04e55413ada173b854286eb86e6812d3a50` (Cargo.lock pin for crates.io `0.6.9`) |
| **OpenCADStudio** (`f9597f3d`) + **Solidcore** | Full DWG/DXF application with a headless mode (`--export`, `--each SCRIPT FILE`, `--serve`). Reads ACIS SAT/SAB through Solidcore's own ACIS import, rebuilds a B-rep, and can write **STEP** (`STEPOUT`, exact B-rep via `solidcore-step`) or **STL** (`STLOUT`, from the same tessellated mesh used for screen display). No direct GLB export exists in this app. | OpenCADStudio: GPL-3.0-or-later. Solidcore: Apache-2.0 (confirmed from its own `Cargo.toml`/crates.io metadata, not the GPL the handoff doc guessed) | `HakanSeven12/OpenCADStudio` rev `f9597f3d6770a0ccaa9002fbb8af7eb44a57d07a`; Solidcore rev `f607981467a73a0d2858946322e35db7d9c547e5` |
| **OpenCascade (OCCT)** 7.8.1 | Not a DWG reader. Takes the STEP that OpenCADStudio (or any other STEP-capable tool) writes and tessellates it with `BRepMesh_IncrementalMesh`, exporting GLB via `RWGltf_CafWriter` or STL via `StlAPI_Writer`. This is the "STEP intermediate" route. | LGPL-2.1 with a header-embedding exception (verified from the Debian package's own `copyright` file, not just the project's web page) | Debian trixie package `7.8.1+dfsg1-3` |
| **dwg-rs** (pre-alpha, `5f840b0`) | Rust DWG reader with its own simplistic GLB writer. Its source says unsupported entities are silently skipped. | Apache-2.0 | unchanged from the prior report |
| **LibreDWG** (native `dwgread`/`dwg2dxf`, and the WASM reader) | Parses entities (including the raw ACIS blob) but does not tessellate ACIS solids into triangles; used here for file-format inspection and as the **DWG→DXF** step of a DXF intermediate route | GPL-3.0-or-later | `bb17971e1952e9defc923abb54803447d0555d1f`, built natively this time (`-DDISABLE_WERROR=ON -DLIBREDWG_DISABLE_JSON=ON`, two GCC 14 issues that are warnings upstream treats as errors; `dwgread`/`dwg2dxf` built clean otherwise) |

**Solidcore was not benchmarked as a standalone DWG-reading library.** It has no DWG/DXF front end
of its own — OpenCADStudio supplies the ACIS SAT/SAB bytes and Solidcore only does the B-rep
math and STEP writing. Everything attributed to "OpenCADStudio" below is really the pair.
`ocs_solid`'s own license (GPL-3.0-or-later, inherited from the app) is the binding one for any
future redistribution of this pipeline, not Solidcore's more permissive Apache-2.0.

### 1.2 Build cost (a real deployment number, not a runtime one)

Both OpenCADStudio and acadrust needed non-default settings to build at all inside a capped
container; the as-shipped `Cargo.toml` release profiles (`lto = true, codegen-units = 1`) were each
OOM-killed at 3–7 GiB before these were lowered:

| | Settings that worked | Wall time | Peak container memory |
| --- | --- | --- | --- |
| OpenCADStudio (`cargo build --release -j1`, full app, ~340k lines across the workspace) | `CARGO_PROFILE_RELEASE_LTO=false`, `CODEGEN_UNITS=64`, single job, 10 GiB cap | 105 min on 2 vCPU | under 10 GiB (did not OOM at this setting; did at 7 GiB) |
| acadrust (`cargo build --release --features export --example dwg2glb`) | `LTO=false`, `CODEGEN_UNITS=16`, 1 job, 2.5 GiB cap | 6.2 s (small crate, mostly link time once dependencies were cached) | under 2.5 GiB |

This is a one-time cost for a pinned CI image, not a per-conversion cost, but it is real: a plain
`cargo build --release` of OpenCADStudio on a small CI runner (2 vCPU / 7 GiB, the smallest GitHub-hosted
Linux runner) will not complete without the same profile overrides.

### 1.3 Direct vs. STEP-intermediate vs. STL-intermediate, on real AutoCAD solids

Ground truth (`scripts/acis_truth.py`) decodes each drawing's own ACIS SAT/SAB text directly with
`ezdxf`'s ACIS API — a different code path from every candidate under test — and, for bodies whose
faces are all planar with straight edges, rebuilds an exact reference mesh (closed-form volume,
area, bounds). Curved-face solids (the AutoCAD `Cone.dwg` fixture) use a closed-form analytic
cone instead. `scripts/measure_fidelity.py` then scores a candidate's GLB/STL against that
reference in millimetres, after bringing both into the same frame; distances are the max of
20,000 area-weighted samples each way (candidate→reference and reference→candidate), so a route
that is locally fine but globally wrong (wrong scale, wrong location) cannot hide behind an
averaged number.

| Fixture | Route | Triangles | Max surface deviation | Bounds error | Volume error | Open edges | Outward winding |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `2000/TS1.dwg` (inch box) | acadrust direct | 12 | 0.0000 mm | 0.0000 mm | +0.0000 % | 0 | yes |
| | OpenCADStudio→STEP→OCCT (0.1 mm/20°) | 12 | 0.0000 mm | 0.0000 mm | −0.0002 % | 0 | yes |
| | OpenCADStudio→STL→three.js | 12 | 0.0000 mm | 0.0000 mm | −0.0002 % | 0 | yes |
| | dwg-rs direct | — | **no scored triangles**; see §1.5 | | | | |
| `2000/Cone.dwg` (curved) | acadrust direct (auto tolerance) | 126 | 0.146 mm | 0.000 mm | −0.161 % | 0 | yes |
| | acadrust direct (`--tolerance` → 0.1 mm) | 254 | 0.036 mm | 0.000 mm | −0.040 % | 0 | yes |
| | OpenCADStudio→STEP→OCCT (0.1 mm/20°) | 2,163 | 0.086 mm | 0.005 mm | −0.094 % | 0 | yes |
| | OpenCADStudio→STL→three.js (OCS's own tessellation) | 4,212 | 0.040 mm | 0.000 mm | −0.040 % | 0 | yes |
| `example_2000.dwg` (mm, planar tube) | acadrust direct | 24 | 0.0003 mm | 0.0002 mm | −0.006 % | 0 | yes |
| | OpenCADStudio→STEP→OCCT (default) | 24 | 0.0003 mm | 0.0002 mm | −0.006 % | 0 | yes |
| | OpenCADStudio→STL→three.js | 24 | 0.0008 mm | 0.0008 mm | −0.048 % | 0 | yes |
| `example_2018.dwg` (same drawing, AC1032) | identical to `example_2000` above (table omitted; same 3 routes, same numbers) | | | | | | |

All three real routes are dimensionally correct to well under the furniture target the handoff
set (max(1 mm, 0.1 % of dimension)), closed (no open edges in any route), and have outward-facing
normals (a positive signed volume) — on **these fixtures**. The curved cone shows the expected
trade: coarser tessellation costs real, measurable deviation (0.146 mm at acadrust's default
auto-tolerance vs. 0.036 mm once a 0.1 mm chord tolerance is requested), and the STEP-intermediate
route at the "same" nominal 0.1 mm linear deflection produced a *coarser* mesh (2,163 triangles,
0.086 mm deviation) than acadrust's own direct tessellation at a comparable setting — the two
tools parameterize deflection differently (acadrust: drawing-unit chord tolerance; OCCT:
millimetre linear deflection *and* a separate angular deflection), so this is not a clean
apples-to-apples ratio, only a measured fact to flag before picking numbers for a production
tolerance.

**Correction (2026-12-16, second pass):** an earlier draft of this report said `example_2000.dwg`'s
`3DSOLID` handle `2E1` could not be scored exactly because of a two-loop (holed) face. That was
wrong — a leftover description from an abandoned, hand-rolled SAT-text parser that this report's
final `scripts/acis_truth.py` replaced with ezdxf's own ACIS API before any number above was
produced. Re-run directly against the committed script: the body's own structure is
`"loops_per_face": [1, 1, 1, 1, 1, 2, 1, 2]` — **two of its eight faces genuinely have a hole**
(an outer loop and an inner one) — and it scores `"exact": true` with the same 4,243.18 mm³ volume
used in the table above. The fidelity numbers already reported for `example_2000.dwg` (acadrust
direct, STEP→OCCT, and STL→three.js, all ≤0.0008 mm deviation) were already measured **on a real,
AutoCAD-authored solid with two holed faces**, through every one of this report's three DWG
routes. "Holes / multiple face loops" was closed by evidence already in hand; it only needed this
correction to say so. See §9 for further, newly closed gaps from a second pass requested after
this report's first publication.

### 1.4 Corpus-wide coverage (all 144 DWG/DXF files in the LibreDWG test-data tree)

`scripts/corpus_dwg.py` ran every converter over every file in one pass inside a single
resource-capped, offline container (2 vCPU / 2 GiB, 120 s per file per tool); raw results are
`results/dwg-corpus.jsonl`.

| | Opened/read | Notes |
| --- | --- | --- |
| LibreDWG (`dwg2dxf`) | 144 / 144 | Used as the inventory tool; reports but does not fail on "unstable class" warnings |
| acadrust | 138 / 144 | Refuses R9/R10-era versions it does not claim (`AC1.40`, `AC2.10`, `AC1003`, `AC1004`) — a declared limitation, not a crash |
| OpenCADStudio | 137 / 144 | Same 6 unsupported-version refusals as acadrust, plus one real blocker (below) |
| dwg-rs | 133 / 144 | Exits 0 on 133; the 1 unsupported-version file plus 10 pre-R13 files it does not claim to read |

**Files containing actual 3D geometry**, by LibreDWG's own entity inventory: 11 files have a
`3DSOLID`, 9 have a `REGION`, 1 has a `SURFACE`/`MESH` pair, 14 have loose `3DFACE` entities. On
the 11 `3DSOLID` files: **acadrust produced non-zero triangles on 11/11**, **OpenCADStudio
produced a closed STEP solid and an STL on 11/11**, and **dwg-rs produced at least one triangle
primitive on 9/11** (`sample_2000`-style empty drawings have no solid to begin with and are not
in this count).

**Blocker, recorded rather than hidden**: `2004/Surface.dwg` (the one file with `SURFACE` and
`MESH` entities, no `3DSOLID`) opened and converted correctly in acadrust (6,289 triangles) but
**OpenCADStudio's headless `--each` opened the file and then reported "No drawing open. Use NEW or
OPEN to start a drawing."** for every subsequent command in the same run, on every one of the 5
repeated trials — reproducible, not a fluke. `dwg-rs` also produced zero triangle primitives on
this file (it parses the drawing but its writer evidently does not handle `SURFACE`/`MESH`
entities). This is the one real, reproducible OpenCADStudio-headless gap found in this pass:
non-solid 3D entity types (associative surfaces, mesh) do not survive its headless script runner
the way plain `3DSOLID`/`REGION` entities do. It is recorded here exactly as asked rather than
treated as a pass because the process exit code was 0.

The original benchmark's finding about `dwg-rs`'s Dynblocks output (27.4 MB, 46,938 **line**
primitives, one shared white material, over the 16 MiB item cap) is unchanged and was not
re-benchmarked here; see MODEL-IMPORT-BENCHMARK.md.

### 1.5 dwg-rs: parser-only vs. real conversion, made explicit

dwg-rs reported non-zero "triangle primitives" for 9 of the 11 drawings with a real `3DSOLID`
(including `TS1.dwg`, `Cone.dwg`, `example_2000.dwg`, `example_2018.dwg`), which could look like
working 3D solid support from the structural count alone. **Scoring its output against the same
ground-truth solids used above found zero output triangles inside the reference solid's
bounding box** for all four of those files (`"status": "solid-missing"` in
`results/dwg-fidelity.jsonl`) — whatever `dwg-rs` draws for a "triangle primitive" on these
drawings is not the solid itself, or is placed somewhere the reference bounds (grown by a 2 mm
margin) do not reach. This is new evidence beyond the original report's observation that
`dwg-rs`'s DWG→GLB writer shares one white material and silently skips unsupported entities: a
non-zero triangle count from this tool is not evidence of a correct — or even located — solid.
**Reject `dwg-rs` for solid conversion** on the evidence gathered in both reports; it remains a
candidate worth watching only for line/wireframe drawings, where its structural output was never
in question.

### 1.6 Performance, same corpus, resource-capped containers

Medians of up to 5 repeated trials (3 for the largest file, to bound total run time), 2 vCPU /
2 GiB / no network per trial; full ranges and every individual trial are in
`results/dwg-runs.jsonl`.

| Fixture (triangles in the real solid) | Route | Median wall time | Median peak RSS |
| --- | --- | ---: | ---: |
| `TS1.dwg` (12 tri reference) | acadrust direct | 0.022 s | 12.6 MiB |
| | OpenCADStudio→STEP→OCCT | 0.158 s | 158.0 MiB |
| | OpenCADStudio→STL→three.js | 0.146 s | 158.8 MiB |
| | LibreDWG WASM parse only | 0.383 s | 164.1 MiB |
| | dwg-rs direct | 0.003 s | 4.3 MiB |
| `2007/ATMOS-DC22S.dwg` (57 solids, 1.12M acadrust-default triangles) | acadrust direct, default tolerance | 22.70 s | 336.9 MiB |
| | acadrust direct, 0.1 mm tolerance | 0.586 s | 39.2 MiB |
| | OpenCADStudio→STEP→OCCT (0.1 mm/20°) | 8.30 s | 251.3 MiB |
| | OpenCADStudio→STL→three.js | 4.29 s | 261.2 MiB |
| | OpenCADStudio `STEPOUT` alone (no OCCT step) | 6.23 s | 253.8 MiB |
| | OpenCADStudio `STLOUT` alone | 4.60 s | 260.0 MiB |

The single largest real cost on this corpus is **acadrust's own default (auto-derived) tessellation
tolerance on a large multi-solid drawing**: 22.7 s and a 32.2 MB GLB (1.12M triangles, over the
16 MiB item cap by 2×) for one file. Requesting a 0.1 mm chord tolerance explicitly brought the
same file to 0.586 s and 2.5 MB (92,696 triangles) — **a tolerance control knob exists and
matters enormously**; shipping acadrust with its default tolerance on arbitrary user drawings
would be a real availability risk, shipping it with an explicit tolerance tied to the item's
target size budget would not. OpenCADStudio's own in-process tessellation (used by both its
`STEPOUT`+OCCT route and its `STLOUT` route) is 3–4× faster than OCCT re-tessellating that STEP,
because the OCCT route re-parses and re-meshes geometry OpenCADStudio had already meshed once for
its own STL.

OpenCADStudio consistently used ~150–260 MiB RSS even for the trivial `TS1.dwg` — this is the
cost of starting the whole desktop-app binary (UI toolkit statics, i18n catalogs, font and icon
tables baked in at compile time) in a process meant to also run headless, not a cost that scales
with the drawing. acadrust and dwg-rs, built as narrow single-purpose examples, start at a few
MiB and scale with the drawing's actual size.

### 1.7 STEP tessellation tolerance sweep (synthetic, exact ground truth)

Synthetic STEP fixtures (box, cylinder, sphere, torus, a plate with a drilled hole, a filleted
box, a 5-part colored assembly, a 144-part drilled-plate "large assembly") were generated directly
with OCCT's own geometry kernel (`env/occt_convert.cpp fixtures`), so their exact analytic answer
is known independent of any converter (`scripts/references.py`). All of OCCT's `occt-coarse`
(1 mm/30°), `occt-default` (0.1 mm/20°) and `occt-fine` (0.01 mm/5°) tiers, and FreeCAD 1.0.0's
own STEP import + `MeshPart.meshFromShape` at the same 0.1 mm/20° setting, were scored. Full table
in `results/step-fidelity.jsonl`; the curved-surface cases show the expected monotonic trend:

| Fixture | Tolerance tier | Triangles | Max deviation | Volume error |
| --- | --- | ---: | ---: | ---: |
| sphere r150 mm | coarse | 1,504 | 0.737 mm | −0.935 % |
| | default | 15,018 | 0.203 mm | −0.098 % |
| | fine | 150,970 | 0.013 mm | −0.010 % |
| torus R200/r50 mm | coarse | 2,400 | 0.912 mm | −1.398 % |
| | default | 22,436 | 0.098 mm | −0.157 % |
| | fine | 221,662 | 0.010 mm | −0.016 % |
| box/cylinder/plate/fillet (flat or single-curvature faces) | any tier | exact or near-exact | ≤0.56 mm at coarse, ≤0.07 mm at fine | within ±0.12 % at every tier |

**FreeCAD and OCCT's own `occt-default` tier produced byte-identical triangle counts and fidelity
numbers** on every fixture (both ultimately call OCCT's `BRepMesh_IncrementalMesh` with the same
parameters; FreeCAD is a UI and Python layer over the same kernel, not an independent tessellator)
— this is a useful fact for deployment choice: **there is no fidelity reason to run the much
heavier FreeCAD process (130–160 MiB RSS, ~0.5–2 s per file, Debian package pulls in Python,
Coin3D/Qt-adjacent libraries) when the thinner, purpose-built OCCT converter (~43–90 MiB RSS,
~0.05–2 s) gives the same mesh.** Use FreeCAD only if a feature OCCT's raw API does not expose
directly (its sketch/constraint/assembly workbenches, its own format import beyond STEP) is
actually needed.

The 144-part assembly (a stand-in for a dense real DWG/STEP import) converted in 1.0–2.0 s across
every tier and never used more than 99 MiB — tessellation tolerance dominates per-part cost far
more than part count does at this scale.

The 5-part colored STEP assembly preserved **node hierarchy (one root with 5 named children,
matching the names given when the STEP was authored), per-part color (`baseColorFactor` on 3
distinct materials matching the 3 colors assigned), and relative pivots/offsets (each door and
knob's translation matches the authored placement)** through both OCCT and FreeCAD — direct
evidence for the "preserve hierarchy, pivots and materials" requirement, at least for this STEP
path. STL has none of this (a single unnamed, uncolored triangle soup), which is the real
trade-off of the STL-intermediate route versus STEP.

### 1.8 Recommendation: DWG 3D solids

No single candidate is unconditionally best; pick by what the drawing contains and what a
"reliable" conversion needs to preserve:

- **For a `3DSOLID`/`REGION`/`BODY` DWG, with a tessellation tolerance explicitly set from the
  target size budget** (never the default): either **acadrust direct→GLB** (simplest pipeline,
  smallest process, MPL-2.0; weakest license-review burden) or **OpenCADStudio→STEP→OCCT**
  (preserves exact B-rep as an intermediate artifact worth keeping, preserves assembly hierarchy
  and per-part materials/colors, GPL-3.0 exposure from OpenCADStudio itself). Both were
  dimensionally correct to well under the furniture target on every fixture scored here.
- **If the drawing has non-solid 3D entities** (`SURFACE`, `MESH`, the `2004/Surface.dwg` case),
  acadrust is currently the only one of the three that converts it at all; OpenCADStudio's
  headless runner does not handle this drawing, a reproducible gap, not a one-off.
- **Reject `dwg-rs`** for anything claiming to be a solid; its own source already said it skips
  unsupported entities, and this report adds that even its "triangle primitive" output on real
  solids does not land on the solid.
- **STL as the sole interchange** (the option OBJECTS.md already documents for a person's own
  AutoCAD export) loses hierarchy, materials, and the exact B-rep; it is a legitimate fallback,
  not an equivalent, to a STEP- or direct-ACIS-tessellation path.
- An explicit per-job tessellation tolerance, derived from the item's target triangle/byte budget
  (§3), is not optional: the single worst number in this whole report (22.7 s / 32 MB / 1.12M
  triangles from one real drawing at a tool's own default) came entirely from skipping it.

## 2. Blender: beyond the first report

New fixtures (`fixtures/make_blend_fixtures.py`, `env/measure.c`-timed, `results/blender-runs.jsonl`
and `results/blender-export-policies.jsonl`) extend the original box/bevel/400-boxes/legacy set.

### 2.1 Unit handling: the centimeter mismatch, root-caused and fixed in a prototype

The original report found the physical 0.4×1×0.3 m centimeter-scale fixture re-imports 100× too
small. Testing the same physical box authored at 4 different Blender unit scales confirms the
cause is **`export_apply`/the default glTF exporter silently baking the scene's `scale_length`
only when it is 1.0**:

| Unit scale (`scale_length`) | GLB size, default export | GLB size, with an explicit unit-scale empty parent |
| --- | ---: | ---: |
| 1.0 (metres) | 0.4 × 1.0 × 0.3 m (correct) | 0.4 × 1.0 × 0.3 m |
| 0.01 (centimetres) | **40 × 100 × 30 m** (100× too big) | 0.4 × 1.0 × 0.3 m |
| 0.001 (millimetres) | **400 × 1000 × 300 m** (1000× too big) | 0.4 × 1.0 × 0.3 m |
| 0.0254 (inches) | **15.7 × 39.4 × 11.8 m** (39.4× too big) | 0.4 × 1.0 × 0.3 m |
| The original `centimeter.blend` fixture | 1 × 1 × 1 m (its 1 m cube, unscaled: the file is actually a unit-scale-0.01 scene with a 1×1×1 object, so Blender's *displayed* 0.01 m is reported as 1.0 m by the raw exporter) | 0.01 × 0.01 × 0.01 m (matches the file's own `scale_length`) |

Root cause confirmed directly: Blender's `export_scene.gltf` writes object-space geometry in
Blender units and leaves `scale_length` to the caller — it is a *scene display setting*, not
something the exporter bakes in, regardless of `export_apply`. The fix verified here
(`scripts/blender_export.py --unitfix`, **prototype only, not wired into any pipeline**): parent
every scene root under a temporary empty scaled by `scene.unit_settings.scale_length` before
export, entirely in memory, never touching the saved `.blend`. This also correctly handles the
one case that would silently corrupt a naive "just multiply all exported positions" fix: a
parented, keyframe-animated child object (`unit-cm-animated.blend`, a drawer-like lid on a base,
animated between two keyframed heights) — the empty-parent approach scaled the whole rig
correctly (0.4 × 1.03 × 0.3 m, both static dimensions and the keyframed translation channel
preserved) without double-scaling the child's own already-relative-to-parent position.

### 2.2 Modifiers, instancing and shape keys: what `export_apply=True` actually catches

| Fixture | `default` export | `export_apply=True` | What this shows |
| --- | --- | --- | --- |
| Array modifier, 5 instances | 12 triangles (1 cube) | 60 triangles (5 cubes) | Confirms the original finding generalizes past the bevel case |
| Shape key ("Tall") + Subdivision modifier | 12 triangles, **1 morph target exported, dimensions unchanged (0.4 m cube)** | 192 triangles, **0 morph targets, dimensions 0.336 × 0.588 × 0.336 m** | `export_apply` evaluates the modifier stack and bakes the shape key's *current* value into the mesh, silently dropping the morph target and changing the shape. A tool wanting both subdivision *and* a working morph target in glTF needs a different export strategy than a blanket `export_apply=True`. |
| Geometry Nodes, **instance** output (not realized) | 12 triangles (just the un-instanced cube) | **0 triangles, a 1-node, meshless GLB** | `export_apply` does not evaluate Geometry Nodes instancing at all by default. |
| Same, with `export_gn_mesh=True` | — | 288 triangles, 25 nodes, correct 2.7×0.2×1.7 m bounds (24 instances on a 6×4 grid) | A **separate exporter flag** is required for Geometry Nodes; `export_apply` alone is not sufficient. |
| Geometry Nodes, **Realize Instances** node added | 12 triangles | 288 triangles (same 24-instance result), **1 single mesh node**, no `export_gn_mesh` needed | Realizing inside the node tree is the more robust fix: it needs no special exporter flag, and the result has ordinary mesh topology other tools can simplify/edit, instead of a GPU-instancing GLB extension. |

### 2.3 PBR materials, missing textures, linked libraries

- A glass (`KHR_materials_transmission` + `KHR_materials_ior`), an alpha-blended, and a metallic
  material on three separate objects all exported with the expected extension and
  `alphaMode` (`BLEND` only on the alpha object) — glTF's PBR extensions cover transmission and
  IOR directly; a renderer that does not implement them (the editor's current viewer does not
  list `KHR_materials_transmission` among its configured decoders/extensions) will show a glass
  object as an opaque colored one rather than failing, which is a silent-degradation risk worth a
  warning in any future import UI, not a hard blocker.
- A material referencing a missing external image file (`//textures/does-not-exist.png`) exported
  without error and without an image in the GLB — Blender does not fail the export, it just drops
  the texture slot. A caller cannot distinguish "no texture was ever authored" from "the texture
  was authored but its file is missing" from the GLB alone; this has to be checked from the
  `.blend`'s own image data-blocks before export, which is exactly what the existing
  `tools/model-import/blender_compare.py` prototype's inventory already does (file-path warnings),
  confirmed still working on this new fixture.
- Linking one object from a second `.blend` and exporting the file with the library present
  produced the expected combined scene (2 objects, correct combined bounds). **Copying only the
  main file and exporting without its library present produced a GLB anyway** (one object instead
  of two, dimensions 0.2 × 0.2 × 0.2 m — just the local, non-linked object) with **no process
  error and no non-zero exit code** — Blender logs `WARNING 1 libraries and 1 linked data-blocks
  are missing` to its own log stream, which a caller must capture and check explicitly; a bare
  "did the export command succeed" check would silently publish an incomplete scene.

### 2.4 Dense mesh and a large packed texture: where the real cost is

- A 1,046,528-triangle smooth UV sphere exported in 2.2 s median, 787 MiB peak Blender RSS, to a
  29.4 MB GLB — comfortably past the 16 MiB item cap on triangle count alone, before any texture
  is considered (§4 covers what optimizing this back down costs and preserves).
- A single packed 4096×4096 RGBA PNG (procedurally generated, not a photo, to stay license-free)
  on a simple 12-triangle panel exported in 1.1 s, 429 MiB peak Blender RSS, to a 27.4 MB GLB — the
  *geometry* here is trivial; **the texture alone is almost the entire file size and most of the
  export-time memory**, exactly the risk NEXT.md flagged ("a 4096×4096 RGBA8 texture is 64 MiB
  decoded before mipmaps") and exactly why any size budget needs a texture-pixel dimension rule,
  not just a byte count (§3, §4).

### 2.5 Assimp and @arcue/blend: reader comparison, now against a wider fixture set

`env/assimp.Dockerfile` pins Debian trixie's `assimp-utils` 5.4.3. Run against every Blender
fixture used in this report (`results/blend-readers.jsonl`):

- **Assimp 5.4.3 opened only the 3 legacy pre-2.80 fixtures** (`BlenderDefault_276`,
  `SuzanneSubdiv_252`, `TexturedPlane_ImageUvPacked_248`) and **failed on every single file saved
  by Blender 5.0.1**, including the plain box, even with compression explicitly disabled
  (`compress=False` at save time) — `BLEND: invalid size of file block`. This is Assimp's BLEND
  importer being incompatible with the current `.blend` file-block structure itself, independent
  of compression; it is not a viable reader for anything a current Blender writes.
- **`@arcue/blend` 0.1.0 opened every Blender-5.0.1-written fixture** in this report's new set
  (modifiers, Geometry Nodes, shape keys, PBR materials, missing textures, linked libraries, the
  dense mesh, the 4K texture) and refused the 3 legacy files exactly as its own error message
  says ("files from Blender 2.80 on can be read") — the inverse compatibility boundary from
  Assimp. Its per-file warnings were accurate against ground truth built in this session:
  `modifier-not-applied` on every modifier-bearing fixture (array, both Geometry Nodes variants,
  shape-key+subsurf), `library-not-loaded` on the main file opened without its linked library, and
  `material-approximated` on the glass/alpha/metal fixture. It reported no animation data at all
  for the keyframed cabinet fixture (silent, not a warning) — confirming the original report's
  characterization: a reader/inspector, not a scene-to-GLB adapter, and animation is outside its
  current scope.

## 3. Asset-size limits: audit and measured tiers

### 3.1 Every enforcement point found, with file:line

| # | Where | What it enforces | Value |
| --- | --- | --- | --- |
| 1 | `packages/core/src/lib/workspace-glb.ts:3` | `MAX_ITEM_BYTES`, the shared constant everything below reuses | 16 MiB |
| 2 | `packages/core/src/lib/workspace-glb.ts:41` (`isEmbeddedItemGlb`) | Structural GLB validator: magic/version/chunk layout, single embedded buffer, buffer-view bounds, accessor count ≤ 4,000,000, at least one mesh node | n/a (boolean) |
| 3 | `apps/editor/lib/import-item.ts:74` | Browser-side pre-check before `arrayBuffer()`/parse | `file.size > MAX_ITEM_BYTES` rejected client-side |
| 4 | `apps/editor/app/api/workspace-items/route.ts:24` | HTTP body cap on `POST /api/workspace-items` | `MAX_ITEM_BYTES + 300 KiB` (headroom for multipart framing + JSON metadata + the JPEG thumbnail) |
| 5 | `apps/editor/lib/artifact-upload-limit.ts` (`readBodyWithin`) | How #4 and #6 actually enforce their cap: declared `Content-Length` over the limit is refused before reading; an undeclared/chunked body is cancelled mid-stream the instant it crosses the limit | n/a |
| 6 | `apps/editor/app/api/artifacts/[sha256]/route.ts:50` | HTTP body cap on `PUT /api/artifacts/{sha256}` | `MAX_ARTIFACT_BYTES` = `CAPTURE_MAX_ARTIFACT_BYTES` (`packages/core/src/capture/streams.ts:13`) = 16 MiB, or 96 MiB (`CAPTURE_MAX_SPLAT_ARTIFACT_BYTES`, `packages/core/src/capture/splat.ts:25`) only with `X-Artifact-Kind: gaussian-splat` |
| 7 | `apps/editor/next.config.ts:76-79` | Next.js's own proxy body buffer, **ahead of every route above** | `proxyClientMaxBodySize: '17mb'` (and a separate `serverActions.bodySizeLimit: '100mb'`, unrelated to this upload path) |
| 8 | `/etc/nginx/sites-enabled/spatial-studio.faizmuttaqin.com.conf` (VM, not in this repo) | Outer reverse-proxy body cap | `client_max_body_size 100m` — slacker than #7, so never the binding limit today |
| 9 | `packages/mcp/src/tools/save-workspace-item.ts:38` | MCP `save_workspace_item`'s own size check before reading the artifact store | `size <= MAX_ITEM_BYTES` (same shared constant, not independent) |
| 10 | `packages/mcp/src/storage/workspace-items.ts` (`WorkspaceItems.save`) | Re-validates `isEmbeddedItemGlb` server-side regardless of upload path, including the MCP path | n/a |
| 11 | `packages/core/src/agent-operations/asset-views.ts:34` | `MAX_JSON_CHUNK`, bounding how much of a GLB's **JSON chunk header** a view-dimension read will parse, independent of the 16 MiB whole-file cap | 8 MiB |
| 12 | `packages/core/src/agent-operations/asset-views.ts:72` | Thumbnail/picture byte cap for an asset "view" | `MAX_PICTURE_BYTES` = 4 MiB |

### 3.2 Two gaps #2 already documents, now reproduced with concrete files

Everything below was generated by `scripts/make_probe_glbs.mjs` (plain Node, no third-party
dependency, byte-exact constructions) and sent to a **disposable, offline, resource-capped copy**
of the production editor image (`spatial-studio-editor:c494f832`, its own tmpfs data directory, a
random per-run bearer token, no network) — never the running deployment.

- **`node-cycle.glb`** (a node that is its own child): accepted, `201`. OBJECTS.md already names
  this exact gap ("a node cycle... passes the server check and only fails when an editor loads
  it"); this is a concrete reproduction of it.
- **`unknown-required-extension.glb`** (`extensionsRequired: ["ACME_not_real"]`): accepted, `201`.
  Same already-documented gap, reproduced.
- **New in this pass**: **`accessor-count-4M-tiny-buffer.glb`** — a `POSITION` accessor declaring
  `count: 4_000_000` (just at the schema's own cap) while its `bufferView` is genuinely only 36
  bytes: accepted, `201`. The validator checks that each *declared* buffer view fits inside the
  file's single buffer, but never checks that an accessor's declared `count × componentSize ×
  numComponents` actually fits inside *its own* buffer view. This is the same root cause as
  OBJECTS.md's "broken accessor" note, now isolated to one specific, previously-unstated rule:
  **the validator never dereferences `accessor.bufferView` against the `bufferViews` array at
  all** (confirmed by also sending `broken-accessor-view.glb`, whose accessor points at
  `bufferView` index 99 of an array with 1 element — also accepted, `201`).
- Every boundary size case behaved exactly as the constants predict: 16 MiB − 4 B → `201`; exactly
  16 MiB → `201`; 16 MiB + 4 B → `400 invalid_item` (small enough to be read, then rejected by the
  byte-length check inside `isEmbeddedItemGlb`); 16 MiB + 512 KiB and 18 MiB → `413 too_large`
  (over the `+300 KiB` HTTP headroom, rejected before being fully read). The artifact route (no
  headroom) rejected at exactly 16 MiB + 4 B with `413`. Truncated, bad-magic,
  wrong-declared-length and external-URI files were all correctly rejected with `400`. Full
  request/response log: `results/limits-http-item.jsonl`, `results/limits-http-artifact.jsonl`.

### 3.3 Experimental output-size tiers (16/32/64/128/256 MiB), measured, not assumed safe

A patched copy of the editor image (raised compiled byte-cap and matching Next.js proxy limit;
**the running production image and its compiled limits were never touched** — this is a from-scratch
derived image, discarded after each tier) received real, valid, indexed-mesh GLBs built at each
tier (`scripts/make_probe_glbs.mjs tiers`, plain height-field geometry, no external dependency) at
1 and then 2 concurrent uploads, inside a container capped at the editor's actual production
memory limit (2 GiB, read from the running container's own `HostConfig.Memory`):

| Cap tested | 1 concurrent upload | 2 concurrent uploads | Server container peak memory (2 uploads) |
| --- | --- | --- | --- |
| 16 MiB (current) | 0.97 s, stored | both stored, 0.47–0.55 s each | 293 MiB |
| 32 MiB | 0.67 s, stored | both stored, 0.59–0.65 s each | 456 MiB |
| 64 MiB | 0.53 s, stored | both stored, 1.41–1.50 s each | 811 MiB |
| 128 MiB | 1.14 s, stored | both stored, 7.90–8.31 s each | 1,525 MiB |
| 256 MiB | 6.96 s, stored | **both failed** (`UND_ERR_SOCKET`); **the server container was OOM-killed** | n/a (killed before `memory.peak` could be read past the limit) |

This is a direct, reproducible demonstration that **the editor's own body-buffering strategy
(`readBodyWithin` allocates one full-size `Uint8Array` up front when `Content-Length` is known,
then the route holds the parsed model, the picture, and a re-encoded multipart response
concurrently) scales memory roughly linearly with `concurrent uploads × cap size`**, and that a
raised cap needs either a correspondingly raised memory limit or a concurrency guard (the kind
`MAX_CONCURRENT_LARGE_UPLOADS = 2` already in `apps/editor/app/api/artifacts/[sha256]/route.ts`
provides for the splat path, but `workspace-items` does not have). **At today's current 16 MiB cap
on the production image itself** (not a derived tier), 8 and 16 concurrent full-size (16 MiB)
uploads both completed inside the same 2 GiB limit (790 MiB and 1,329 MiB peak); **32 concurrent
16 MiB uploads OOM-killed the container**. A 16 MiB cap is not free at high concurrency either —
there is no concurrency limit on this route today, only a 120-requests-per-minute-per-IP rate
limit (`DEFAULT_RATE_LIMIT_PER_MINUTE`), which 32 simultaneous connections from one IP does not
hit before the body-buffering cost does.

A secondary, narrower finding from the same experiment: on the unmodified, unauthenticated
request path, the Next.js reverse-proxy layer (`proxyClientMaxBodySize`) buffers an incoming
body **before** `guardSceneApiRequest`'s auth check runs, so repeated unauthenticated large
uploads still cost proxy-layer memory proportional to `concurrency × body size` even though every
one of them is eventually answered `401`. This did not by itself cause an OOM in the sizes tried
here, but it means the auth check is not the first thing that happens to an incoming large body,
which is worth knowing before raising any cap.

### 3.4 Browser load cost, independent of the upload cap

Loaded headlessly (Chromium + three.js 0.187, the editor's pinned version, software rendering —
not a device timing) with `measure` wrapping the whole browser process:

| What | File size | Container peak memory | Parse time | First frame |
| --- | ---: | ---: | ---: | ---: |
| 16 MiB tier (625,000 triangles) | 14.4 MiB | 370 MiB | 23 ms | 58 ms |
| 32 MiB tier | 31.6 MiB | 488 MiB | 34 ms | 46 ms |
| 64 MiB tier | 63.2 MiB | 652 MiB | 61 ms | 70 ms |
| 128 MiB tier | 126.4 MiB | 981 MiB | 92 ms | 88 ms |
| 256 MiB tier (11.1M triangles) | 255.7 MiB | 1,476 MiB | 167 ms | 123 ms |
| `dense-1m.glb` (uncompressed, 1.05M tri) | 28.0 MiB | 466 MiB | 28 ms | 45 ms |
| Same, Draco-compressed | 0.8 MiB | 505 MiB | 464 ms | 39 ms |
| **16,384 × 16,384 solid-color PNG texture, 12 triangles** | 1.0 MiB | **crashed the page; last reading 3,072 MiB** | — | — |
| 200,000 flat GLB nodes, 8 MiB file, trivial geometry | 7.9 MiB | 950 MiB | **2,103 ms** | 317 ms |
| ATMOS-DC22S.dwg at acadrust's default tolerance | 30.7 MiB | 482 MiB | 29 ms | 45 ms |
| Same, 0.1 mm tolerance | 2.5 MiB | 305 MiB | 8 ms | 30 ms |

**A single, otherwise tiny (12-triangle) GLB with a 16,384×16,384 texture crashed the headless
browser outright** — decoded RGBA at that resolution is 1 GiB before mipmaps, well past what a
software/CPU-bound renderer (and many real GPUs' decode/upload budget) can hold alongside the
rest of a page. This file is **under the current 16 MiB byte cap and passes every existing
structural check** (texture pixel dimensions are checked nowhere in the pipeline today) — direct
confirmation of NEXT.md's instruction to measure "texture pixels... not bytes alone." The
200,000-node file shows the same point for scene-graph size: 8 MiB and a trivial triangle budget
still cost 2.1 s of parse time, almost entirely JS object construction, invisible to a byte or
triangle-count check.

### 3.5 Recommendation: asset limits

- **Keep the production 16 MiB cap today.** Nothing measured here demonstrates it is unsafe at
  today's traffic; raising it is a real, measured memory cost (§3.3) that needs a concurrency
  guard first, independent of trust in any particular uploader.
- **Add a concurrency guard to `/api/workspace-items`**, matching the pattern already used for
  splat artifacts, before considering any cap increase.
- **Add a texture-pixel-dimension check** (e.g., reject or require re-encoding above 4096×4096,
  matching common `GL_MAX_TEXTURE_SIZE` floors) and **a scene-node/mesh-count check**, independent
  of the byte cap — both gaps are demonstrated above with files that pass every existing check.
- **Dereference `accessor.bufferView` against the real `bufferViews` array and check that `count ×
  componentSize × numComponents` fits**, closing the specific mechanism behind OBJECTS.md's
  already-known "broken accessor" gap.
- **Move the auth check ahead of body buffering**, or add a per-connection/per-IP concurrency cap
  at the proxy layer, so an unauthenticated flood of large bodies cannot consume proxy memory
  before being rejected.
- If a larger **master** (pre-optimization) size is ever wanted for CAD-sourced items specifically
  (separate from the **delivery** GLB a project actually loads), the architecture NEXT.md proposed
  — separate source/master/delivery limits, immutable provenance, explicit review before
  publishing a delivery variant — is the right shape; nothing here changes that recommendation,
  it only adds real numbers to size the memory and concurrency side of it.

## 4. glTF delivery-variant optimizers

glTF-Transform 4.5.1, meshoptimizer/gltfpack 1.3.0 (the npm build lacks BasisU; the official
Linux binary release was fetched and pinned by its own release tag for the KTX2 cases — npm's
build is used for every non-KTX2 case), draco3dgltf 1.5.9, and gltf-validator 2.0.0-dev.3.10, all
pinned by exact version/lockfile in `env/gltf/package-lock.json`. Inputs: `BoomBox.glb` and
`Avocado.glb` (Khronos sample assets, CC0-1.0, already used by this repo's own reference test in
OBJECTS.md), the generated `cabinet` fixture (hierarchy + animation + 3 materials), the generated
1.05M-triangle `dense-1m` mesh, and the generated 4K-texture fixture.

### 4.1 Khronos-valid is not the same as accepted by this editor

Every single optimizer variant tried (lossless dedup/reorder, quantization, Draco, meshopt
compression, KTX2 ETC1S/UASTC, WebP, 50 %-ratio simplification, the one-shot `gltf-transform
optimize` preset) passed the Khronos glTF Validator with **0 errors** (`results/optimization-validate.jsonl`).
Running the editor's own `isEmbeddedItemGlb` against the same files found three distinct,
precisely diagnosed rejection causes (`results/optimization-spatial-studio-check.jsonl`, confirmed
by hand-inspecting the rejected files' JSON chunks):

1. **Size alone**: any variant still over 16 MiB is rejected regardless of compression (e.g.
   KTX2-compressing `dense-1m`, a mesh-only file with no texture to begin with, barely changes its
   25 MiB size).
2. **`EXT_meshopt_compression`'s two-buffer layout.** Both `gltfpack -cc` and `gltf-transform
   meshopt`/the `optimize` preset write **two** `buffers[]` entries (an uncompressed fallback plus
   the compressed payload) — `isEmbeddedItemGlb`'s schema requires `buffers: z.tuple([...])`, a
   tuple of **exactly one**. Every meshopt-compressed variant tried is rejected for this reason
   alone, confirmed by inspecting `buffers.length === 2` directly in the rejected files.
3. **KTX2 textures' `mimeType`.** The schema's `images` array requires `mimeType` to be one of
   `image/jpeg | image/png | image/webp`; a KTX2-referenced image has no matching value. Every
   `-tc`/`-tu` (KTX2) variant tried is rejected for this reason, confirmed the same way.

**Draco compression (`gltf-transform draco`) is accepted** — it keeps exactly one buffer (the
compressed payload; `KHR_draco_mesh_compression` accessors carry no `bufferView` of their own, so
the single-buffer tuple check is satisfied) and uses ordinary image `mimeType`s. **Plain
quantization (`gltf-transform quantize`, gltfpack without `-cc`) is also accepted.**

This is a real, specific gap to close (or a real, specific reason to choose Draco over meshopt
compression for this editor today) before recommending EXT_meshopt_compression or KTX2 as a
delivery format here, not a theoretical one.

### 4.2 Fidelity and size, decoded and measured (not taken on faith from the tool's own claim)

Every compressed/simplified variant was **decoded back to plain float geometry** (`scripts/decode_glb.mjs`,
using the same `@gltf-transform` + `draco3dgltf` + `meshoptimizer` packages a real consumer would
use) and measured against its uncompressed source with an independent sampled-distance script
(`scripts/measure_variants.py`), not against the optimizer's own reported error metric:

| Source | Variant | Triangles kept | Mean deviation | p99 | Max |
| --- | --- | --- | ---: | ---: | ---: |
| `dense-1m` (1,046,528 tri, 1.73 m diagonal) | gltfpack `-kn -km -ke` (quantized) | 100 % | 0.0106 mm | 0.031 mm | 0.043 mm |
| | gltf-transform `draco` | 100 % | 0.0106 mm | 0.031 mm | 0.046 mm |
| | gltf-transform `meshopt` | 100 % | 0.0114 mm | 0.034 mm | 0.046 mm |
| | gltfpack `-si 0.5` (50 % simplify) | 50 % | 0.0165 mm | 0.129 mm | 0.544 mm |
| | `gltf-transform optimize` (default preset) | **30.4 %** (its default also simplifies) | 0.0439 mm | 0.207 mm | 0.908 mm |
| `BoomBox` (6,036 tri, 34.4 mm diagonal) | quantized/Draco/meshopt (lossless topology) | 100 % | ~0.0002 mm | ~0.0006 mm | ~0.0009 mm |
| | 50 % simplify | 62 % | 0.0012 mm | 0.0137 mm | 0.0366 mm |
| | `optimize` preset | 94.5 % | 0.0002 mm | 0.0014 mm | 0.0080 mm |

Lossless-topology compression (quantize/Draco/meshopt) costs essentially nothing measurable
(sub-0.05 mm on a 1.7 m object) — quantization bit depth, not compression, is the error source,
and it is already far under any plausible visual threshold. Mesh simplification is the real
fidelity lever and behaves as expected (error grows with the triangle ratio removed); `gltf-transform
optimize`'s *default* behavior quietly simplifies to its own internal ratio (30 % kept on the
dense mesh here) rather than only compressing — **do not point a future pipeline at the one-shot
`optimize` preset expecting lossless behavior; its defaults are a simplification policy, not a
packing one.**

### 4.3 Node hierarchy, pivots, materials, and animation survive compression

The `cabinet` fixture (a 4-node hierarchy: root → carcass/door/drawer/knobs, each with its own
pivot and material, two keyframed clips for a hinged door and a sliding drawer) kept every node
name, every node's world-space origin (hinge and slide pivots, to the metre value, in every
variant inspected: `results/blender-export-policies.jsonl` / the cabinet rows of
`results/optimization-inspect.jsonl`), both animation clips with their correct target node and
channel, and all three named materials, through **every** optimizer variant tried, compressed or
not. This directly answers the "moving-part capabilities" requirement for the optimizer stage:
compression itself is not where moving parts or pivots are at risk; the GLB-schema compatibility
issues in §4.1 are.

### 4.4 Cost of the texture-compression path

KTX2 encoding is by far the slowest step measured in this whole report, and scales with pixel
count far more than file size: ETC1S on the 4K texture fixture took 15.3 s median; **UASTC on the
same file took 64.8 s** (not repeated for the median table given its cost; a single confirmed
run). On the much smaller `BoomBox` textures (max 2K), ETC1S took 5.1 s and UASTC 24.7 s. WebP
and plain resize were both well under 1–2.5 s at every size tried. If KTX2 is ever adopted, its
encode cost belongs in an asynchronous/offline publish step, not a synchronous upload path.

## 5. Recommended conversion pipelines per input format

| Input | Recommended pipeline | Why |
| --- | --- | --- |
| `.blend` | Isolated Blender worker, `export_apply=True` **plus** an explicit unit-scale-empty-parent step (prototype in `scripts/blender_export.py --unitfix`) **plus** `export_gn_mesh=True` or a `Realize Instances` authoring convention for Geometry Nodes. Always capture Blender's own stdout/stderr for missing-library and missing-image warnings; a zero exit code alone does not mean a complete scene. | Only Blender itself evaluates the full modifier/Geometry-Nodes/shape-key stack faithfully; every reader candidate (`@arcue/blend`, Assimp) is read-only and version-boundary-limited (§2.5). |
| `.dwg` with a `3DSOLID`/`REGION`/`BODY` | acadrust direct→GLB **with an explicit chord tolerance** sized from the target triangle/byte budget, **or** OpenCADStudio→STEP, archived as the master, then OCCT→GLB at a tolerance sized the same way for delivery. Prefer the STEP path when hierarchy/per-part color/assembly structure matters; prefer acadrust direct when the drawing is a single part and simplicity/license footprint matters more. | Both were dimensionally correct on every scored fixture; neither is strictly better on every axis (§1.8). |
| `.dwg` with non-solid 3D entities (`SURFACE`, `MESH`) | acadrust direct→GLB only, today. | OpenCADStudio's headless runner does not currently handle this entity mix (§1.4); dwg-rs produces no usable output either. |
| `.dwg` that is 2D only, or pre-R13/unsupported-version | LibreDWG `dwg2dxf` for inspection/DXF export; no 3D path applies. | Matches the original report's recommendation; unchanged. |
| `.step`/`.stp` | OCCT direct (`STEPCAFControl_Reader` → `BRepMesh_IncrementalMesh` → `RWGltf_CafWriter`), tolerance sized from budget. Use FreeCAD only when a feature beyond raw tessellation (sketches, constraints, its own additional format support) is actually needed — it produces identical meshes to OCCT's default tier at several times the process weight (§1.7). | Direct, smallest, fastest, and already preserves hierarchy/color/pivots end to end. |
| `.stl` | Unchanged from the shipped behavior (three.js `STLLoader` → Z-up rotation → `GLTFExporter`), confirmed still correct here as the fallback used inside the DWG STL-intermediate route. | Already production code; no change recommended. |
| GLB delivery-variant optimization | `gltf-transform quantize` and/or `draco` for lossless-topology size reduction (both pass the editor's current schema); mesh simplification only with an explicit, reviewed error budget per §4.2; **hold `EXT_meshopt_compression` and KTX2 textures until the schema gaps in §4.1 are closed**, or explicitly special-case them. | Draco and quantization are measured as both schema-compatible today and fidelity-safe; meshopt/KTX2 are neither rejected for fidelity reasons nor currently usable without a schema change. |

## 6. Recommended asset budgets

These are *proposed* numbers for a future, reviewed implementation of the tiered
source/master/delivery architecture NEXT.md describes — not a change to any shipped constant.
They are sized from the measurements in §3 and §4, not guessed:

| Tier | Byte budget | Other dimensions | Rationale |
| --- | --- | --- | --- |
| **Source** (original `.blend`/`.dwg`/`.step`, kept for provenance) | No byte cap *by this pipeline*; bound only by the existing per-artifact store/quota architecture NEXT.md proposes. | n/a | Nothing about source retention changed here; the 2007 ATMOS DWG used in this report is itself ~0.46 MB, dwarfed by its own converted output. |
| **Master** (full-detail converted candidate: exact STEP B-rep, or an un-decimated GLB) | Up to 64 MiB, **only if** a concurrency guard (§3.3) ships first. | Texture ≤ 4096×4096 per image. Node count unbounded (only the delivery tier needs a node cap, since scene-graph parse cost (§3.4) only matters on the hot load path). | 64 MiB measured safe at 2 concurrent uploads inside today's 2 GiB container (811 MiB peak); 128 MiB measured to cost 7–8 s per upload at 2 concurrent, still inside memory but a worse user-facing latency; 256 MiB measured to OOM the container at only 2 concurrent. |
| **Desktop delivery** | 16 MiB (unchanged) | Triangles: soft target ≤ 300,000 (well under the 1M-triangle fixture's measured 27–45 ms headless browser frame cost even uncompressed); texture ≤ 2048×2048 per image; nodes ≤ 20,000 (the 200,000-node fixture cost 2.1 s parse for essentially no geometry; a tenth of that is a reasonable ceiling pending a real device measurement). | Matches the shipped cap; nothing here argues for raising it without the guard above. |
| **Mobile delivery** | 8 MiB (proposed, not measured on a real device — no real-device test ran in this session; this number is an engineering placeholder, say so to anyone who ships it) | Triangles: soft target ≤ 100,000; texture ≤ 1024×1024 per image; nodes ≤ 5,000. | No Android/iOS device test occurred in this session, unlike the real-device work recorded elsewhere in STATUS.md for scan features; treat every number in this row as **unverified** until a real-device load test runs, exactly as NEXT.md asked when it said "Emulator is not real-device evidence" and "no claim of device performance if unavailable." |

## 7. Explicitly untested or blocked

- Any real mobile/Android or iOS device load test (desktop headless Chromium only, §3.4).
- Solidcore as a standalone DWG/DXF reader (it has none; see §1.1).
- No DWG/DXF in the available corpus (144 files, nor the hand-authored fixtures in §9) contains a
  real external reference (`XREF`); confirmed absent by checking every `BLOCK_RECORD.is_xref` flag
  with ezdxf across the full 318-file corpus, not assumed from a text search. External-reference
  handling by any candidate remains completely untested.
- Whether OpenCADStudio's own headless `STEPOUT` preserves a DWG's nested `BLOCK`/`INSERT`
  hierarchy through to the STEP file was not retested in this pass (it was not rebuilt here, a
  deliberate cost/value call — see §9). The STEP route's hierarchy-preservation capability is
  proven on an OCCT-authored STEP assembly (§1.7), not on a block-hierarchy DWG converted via
  OpenCADStudio specifically.
- HOOPS Exchange, ODA, CAD Exchanger, Spatial 3D InterOp: no lawful evaluation access was already
  available; none purchased or accessed, as instructed.
- A real device's GPU texture-size ceiling and actual out-of-memory behavior for the
  16,384×16,384-texture crash (§3.4) — only headless SwiftShader software rendering was measured;
  a real GPU's crash/degrade behavior at that size was not tested and may differ in either
  direction.
- `gltf-transform` `webp`/resize combined with KTX2 in one pass, and KTX2 UASTC at its full cost on
  the 4K texture repeated for a median (one confirmed timing only, §4.4, given its cost).
- Concurrency beyond 2 (masters) / 64 (today's 16 MiB cap) was not swept exhaustively; the
  reported numbers bound where failure begins, not an exhaustive curve.

## 8. Second pass: hierarchy, coverage and external-dependency gaps

Requested as a follow-up to close specific evidence gaps and verify conclusions before finalizing
a converter decision (see [MODEL-IMPORT-CONVERTER-DECISION.md](MODEL-IMPORT-CONVERTER-DECISION.md)
for the decision itself). Rebuilt only acadrust from source (cheap, a few minutes); deliberately
did **not** rebuild OpenCADStudio (105 minutes, §1.2) for this pass, since nothing here turned on
it — see the decision doc for why.

### 8.1 acadrust's DWG→GLB hierarchy: two real APIs with different trade-offs, now both measured

The `dwg2glb` CLI example this report benchmarked throughout §1 calls `export_document`, which
compiles the **whole drawing into one glTF node and one mesh, split into one primitive per
distinct (layer, color, opacity) material**. Verified again directly: `2007/ATMOS-DC22S.dwg`'s 57
solids produced **1 node, 1 mesh, 7 primitives** (grouped by color, not by part) — confirmed by
parsing the GLB's own JSON chunk, not inferred from the CLI's human-readable summary.

acadrust's library (not exercised by its own example CLI) also exposes `export_document_by_entity`
+ `assemble_glb` (`src/io/export/gltf/mod.rs`, `assembly.rs`) specifically for this: "one GLB per
top-level entity that has faces... placed under a tree of named nodes." A ~50-line Rust harness
calling it directly (`env/acadrust_assembly_glb.rs`) on the same ATMOS drawing produced **59
nodes, 58 meshes, 58 draw calls** — one named node per solid, 1,120,384 of the same triangles
(matching the flat export to within degenerate-triangle rounding) — confirmed by inspecting the
resulting GLB the same way. **The trade-off is real and measured, not assumed**: the by-entity
route trades the flat route's 7 draw calls for 58, because each entity's own material list is no
longer deduplicated across entities. A caller that wants both hierarchy and few draw calls needs
to call `export_document_by_entity` and then run a material-merge/dedup pass (`gltf-transform
dedup`, already shown schema-compatible in §4.1), not expect the CLI's own flattening behavior to
change.

**The granularity has a real limit, also measured, not assumed:** a synthetic DXF fixture
authored directly with ezdxf (`Table` block containing a tabletop, `Leg` block containing a box,
`Table` placed once in modelspace with 4 nested `Leg` inserts inside it — pure DXF `BLOCK`/`INSERT`
structure, no ACIS, so the fixture itself carries no risk of inventing ambiguous geometry) showed
`export_document_by_entity` reports **exactly one top-level entity** for the whole assembly,
matching its own doc comment precisely ("an insert counts as one entity with everything in its
block"): it does not recurse into nested block structure. **acadrust's hierarchy granularity is
"one node per item placed directly in modelspace," not "one node per block definition."** A
cabinet's own door/drawer sub-parts, authored as blocks nested inside the cabinet's own block
definition (not each placed separately in modelspace), would arrive as a single, undivided node
from acadrust by either API. This is the one concrete, acadrust-specific limitation the STEP route
(§1.7's 5-part assembly, which kept per-part nodes through genuine nesting) does not share.

### 8.2 Entity-coverage ledger: what "nothing silently vanished" actually requires checking

Cross-referencing `example_2000.dwg`'s full entity inventory (25 distinct DXF types, from
`scripts/acis_truth.py`'s own `modelspace_counts`, already a by-product of ground-truth
generation) against acadrust's own `dropped`/`skipped`/`fallbacks` report line by line: every
entity type that can carry 3D/visual content (`3DSOLID`, `3DFACE`, `WIPEOUT`, `TOLERANCE`,
`LIGHT`) is accounted for, either in the output triangle count or by name in a warning. Every
entity type that cannot (`LINE`, `LWPOLYLINE`, `ARC`, `SPLINE`, `ELLIPSE`, `POINT`, `TEXT`,
`MTEXT`, `DIMENSION`, `INSERT` of annotation blocks, `ACAD_TABLE`, `MULTILEADER`, `MLINE`, `XLINE`,
`RAY`) is silently absent from both the output and the warnings — **correctly**, since none of
them are 3D geometry to begin with. One genuine wrinkle worth recording precisely: acadrust's own
dropped-fill report names a `"Solid"` category with **15 fills** on this drawing, while the raw
DXF has only **one** literal `SOLID` entity. **acadrust's warning taxonomy is an internal,
compiled-fill classification, not a one-to-one mirror of top-level DXF entity-type names** — a
caller auditing for silent loss cannot just diff `modelspace_counts` against the warning list by
name; it has to know the report's own category meanings (here, almost certainly 2D fill faces
compiled from `HATCH`/`ACAD_TABLE` cell boundaries, not a second hidden `SOLID` entity). Recorded
as a real caveat for anyone building an automated completeness check on top of this report's
coverage-ledger method, not as a defect in acadrust's own report.

### 8.3 Draco/meshopt/KTX2 across the actual Spatial Studio loading paths, confirmed by source and by test

Two different glTF loader configurations exist in this codebase for two different purposes,
confirmed directly from source (not assumed):

- **Upload-time preview** (`apps/editor/lib/import-item.ts:85`): `new GLTFLoader(manager)`, no
  `setDRACOLoader`, no `setMeshoptDecoder`, no `setKTX2Loader` — and its `isEmbeddedItemGlb` check
  one line earlier (`:79`) runs *before* this parse. For a Draco-compressed GLB specifically, the
  check at `:79` **passes** (§4.1: Draco is schema-compatible), so the file reaches the parse at
  `:85`, which then throws `THREE.GLTFLoader: No DRACOLoader instance provided` — confirmed
  empirically in `results/browser-decoder-compatibility.jsonl` (`mode: "import"` on
  `BoomBox__gt-draco.glb`), not just reasoned from the source. **A structurally-accepted,
  schema-valid Draco file still cannot complete today's upload flow**, because the browser-side
  preview parse — which runs before `uploadItem` is ever called — has no decoder for it. This is
  stricter than the server's own validator, and is today's real, first gate.
- **Production item rendering**, once an item is already in the library and placed in a project
  (`packages/nodes/src/item/model-loader.ts:100`, `renderer.tsx:237,242`): `setMeshoptDecoder`,
  `configureKtx2Support`, `setDRACOLoader` are all configured. Confirmed by the same empirical test
  (`mode: "viewer"` in the same results file): every Draco/meshopt/KTX2-compressed variant tried
  loaded and rendered correctly.

**The consequence for a future server-side conversion pipeline (PR #34):** the production
*viewer* already decodes everything the optimizer suite measured; the only blockers to shipping a
compressed delivery variant are (a) the upload-time preview's loader configuration, which a
worker-driven pipeline can simply not use (conversion happens server-side, not in this
browser-side preview path), and (b) the storage validator's schema gaps already identified in
§4.1 (meshopt's two-buffer layout, KTX2's `mimeType`). Draco already clears both today.

### 8.4 Blender external dependencies: a silent multi-level link failure, and silent inclusion of hidden objects

Two new, targeted fixtures (`env/blender_gap_fixtures.py`), both confirmed by inspecting the
resulting GLB's own JSON, not assumed from Blender's console output:

- **A three-file library chain** (`chain-main.blend` links two objects from `mid.blend`, one of
  which — `mid.blend` — itself links a third object, `LeafPart`, from a separate `leaf.blend`).
  The chain **does not survive**: `chain-main.blend`'s own authoring step logged `does not contain
  objects["LeafPart"]` the one time that warning can fire (when the chain was first linked) —
  confirmed by the final, saved file's own GLB export containing exactly the 2 directly-linked
  objects and nothing in place of the third; no missing-data placeholder, no warning, nothing to
  tell a later reader that a third part was ever intended. **A transitive (chained) library link
  in Blender does not resolve, and the loss is visible only at the moment the chain is first
  authored — never again**, including to the existing inventory prototype
  (`tools/model-import/blender_compare.py`), which can only report the libraries a file actually,
  successfully links, not ones a now-silent failure meant it never got. This is a sharper and more
  concerning version of the already-documented single-level "missing library" gap (§2.3): a
  caller cannot detect this class of loss from the final `.blend` alone, at all.
- **Hidden objects export by default.** A scene with one plain object, one `hide_render = True`
  object and one `hide_viewport = True` object all exported identically — **all three objects are
  present in the output GLB** — because this report's export call (`export_apply=True` only, every
  other option left at the exporter's default) does not filter by Blender-side visibility. A
  person who hides a reference or blockout object in Blender, expecting it to stay out of a
  delivered model, would be surprised to find it published anyway; this is the mirror-image risk
  of "silently omitted" geometry — **silently included** geometry — and needs an explicit,
  reviewed export option (or a pre-export visibility audit) in any future pipeline, not an
  assumption that Blender's own hide flags do what a glTF consumer would expect.

## Reproduction

See [`benchmarks/model-import/followup/README.md`](benchmarks/model-import/followup/README.md) for
exact image digests, pinned commits/lockfiles, and the commands behind every table above. Every
script referenced is under `benchmarks/model-import/followup/{env,scripts}`; every raw trial is
under `benchmarks/model-import/followup/results/*.jsonl`; reference meshes and small renders are
under `benchmarks/model-import/followup/fixtures/references` and `results/renders`. Large generated
fixtures (the 4K texture, the 1M-triangle mesh, the DWG corpus, built converter binaries) are not
committed; the README names where they come from and how to regenerate them byte-for-byte.
