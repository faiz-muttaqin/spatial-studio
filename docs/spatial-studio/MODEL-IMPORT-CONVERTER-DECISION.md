# Model import: converter decision

Status: research decision, revised 2026-12-17 after a cross-review with PR #34's independent
lifecycle review. It chooses which converters sit behind the
[converter contract (v1.0)](MODEL-IMPORT-CONVERTER-CONTRACT.md) and records the evidence, licences,
limits and acceptance tests. **Profiles, hard budgets, the request/result types, failure codes and
the isolation gate are normative in the contract, not here.** Evidence is in
[MODEL-IMPORT-BENCHMARK.md](MODEL-IMPORT-BENCHMARK.md) and
[MODEL-IMPORT-BENCHMARK-FOLLOWUP.md](MODEL-IMPORT-BENCHMARK-FOLLOWUP.md). Nothing is implemented,
deployed or merged by this document, and the running service was untouched throughout.

**Owner direction, 2026-12-17.** Blender, acadrust and OCCT are the primary converters. OpenCADStudio,
tus, Draco, meshopt and KTX2 are **deferred**: documented here, not integrated in the first
implementation. Native streaming `PUT` is the initial upload mechanism. Stricter admission is
approved for new uploads, existing saved assets are preserved, and current production byte limits
stay unchanged.

PR #34 owns upload, capabilities, staging, the queue, recovery, **retention, cleanup and
publication policy**. This document and the contract own converter selection, fidelity and the
adapter's shape, and nothing else.

## 1. Decision

| Role | Tool | Input | Notes |
| --- | --- | --- | --- |
| Primary | Blender 5.0.1 CLI, headless, `-Y`, modifiers evaluated, a fixed adapter script that applies the unit scale and reports dependencies | `.blend` | Only tool that evaluates modifiers, Geometry Nodes, shape keys and animation. Readers (`@arcue/blend`, Assimp) cannot replace it |
| Primary | acadrust 0.6.9 | `.dwg`, `.dxf` with `3DSOLID`, `REGION`, `BODY`, `SURFACE`, `MESH`, `3DFACE` | Library API (`export_document_by_entity` + `assemble_glb`) for per-entity nodes; the example CLI flattens |
| Primary | OCCT 7.8.1 (`STEPCAFControl_Reader` → `BRepMesh_IncrementalMesh` → `RWGltf_CafWriter`) | `.step`, `.stp` | Keeps hierarchy, names, colours and pivots |
| **Deferred** (optional alternate, explicit only, if ever integrated) | OpenCADStudio (+ Solidcore) → STEP → OCCT | `.dwg`, `.dxf` that OpenCADStudio can open | **Not a fallback.** Not integrated in the first implementation by owner direction. See §1.1 |
| Delivery steps | glTF-Transform: `quantize`, `dedup`, `resize`, `simplify` | GLB | Only as explicit, reported steps; never the `optimize` preset |
| Unchanged | Existing browser-side GLB and STL import | self-contained `.glb`, `.stl` | Not routed through the converter contract in v1 |

### 1.1 What OpenCADStudio is, and is not

An earlier revision of this document called OpenCADStudio the fallback for inputs acadrust cannot
convert, with `SURFACE`/`MESH` drawings as the example. **The evidence says the opposite.** On
`2004/Surface.dwg` acadrust produced 6,289 triangles and OpenCADStudio's headless runner could not
open the file ("No drawing open") yet exited 0, on all five trials. Across the 144-file corpus, 11
files produced geometry in both tools, 4 only in acadrust, and none only in OpenCADStudio. The
files both refuse are the same pre-R13 versions. There is therefore no demonstrated case in which
trying OpenCADStudio after an acadrust failure helps, and the contract never routes to it
automatically.

It stays, as an alternate a person or policy selects on purpose, for what only it produces: an exact
STEP B-rep for a file both tools open, which can be re-tessellated at any profile without
re-reading the DWG. The price is real and is not outweighed by any measured advantage in
correctness: both routes were dimensionally correct on every scored fixture (0.0000 to 0.146 mm).
It needs 105 minutes and a 10 GiB build container on 2 vCPU, ships a 365 MiB binary that starts at
about 150 MiB resident for even a trivial drawing, and is GPL-3.0-or-later. If those costs are not
worth a STEP master, drop it; nothing else in this decision depends on it.

### 1.2 Not selected, and why

- **FreeCAD**: its tessellation is OCCT's. Counts and deviations were identical to OCCT's own
  default tier on every fixture, at three to four times the process weight (130–160 MiB resident
  against 43–90 MiB) and with the colours lost from the GLB. Redundant, not incapable.
- **dwg-rs**: rejected. It reported "triangle primitives" on 9 of 11 solid drawings, and scoring
  against independent ground truth found none of them inside the real solid's bounds on any file
  scored. A non-zero count from it proves nothing.
- **LibreDWG (native and WASM)**: inspection and DXF export only. Neither tessellates ACIS.
  GPL-3.0-or-later.
- **Assimp**: opened only the three pre-2.80 `.blend` files and failed on every file a current
  Blender writes, including uncompressed ones.
- **HOOPS Exchange, ODA, CAD Exchanger, Spatial 3D InterOp**: not evaluated; no lawful evaluation
  access existed and none was bought. A future need for one is a new decision.
- **Solidcore alone**: it has no DWG reader; it is OpenCADStudio's dependency.

## 2. Licences, size, runtime and build (from lockfiles, package metadata and measurements)

| Tool | Licence | Redistribution | Size | Runtime dependencies | Build |
| --- | --- | --- | --- | --- | --- |
| Blender 5.0.1 | GPL-3.0-or-later | Running it as a worker does not make the application GPL; shipping or modifying Blender would carry GPL obligations | ~1.9 GB trial image (not optimised) | Python with NumPy for the glTF exporter | Install a release; no build |
| acadrust 0.6.9 | MPL-2.0 | File-level copyleft on acadrust's own files only. **All 127 crates in its normal and build graph for Linux with `export` are permissive** (MIT, Apache-2.0, BSD, ISC, Zlib, Unlicense, 0BSD, BSL-1.0; Unicode-3.0 data in `unicode-ident`); no GPL, LGPL or AGPL | `dwg2glb` 11.9 MB | glibc only | 5 min once cached; needed `lto=false`, `codegen-units=16` to build in 2.5 GiB (its profile is fat LTO, 1 unit) |
| OCCT 7.8.1 | LGPL-2.1 with a header-embedding exception (Debian package `copyright`) | Dynamic linking is fine; do not link statically without review | ~75 MiB installed across six runtime packages | `libocct-*-7.8` | A ~270-line converter against the packaged headers (`env/occt_convert.cpp`); seconds |
| OpenCADStudio + Solidcore | GPL-3.0-or-later (application); Apache-2.0 (Solidcore) | The application's GPL governs the binary; its transitive crates were not re-audited | 365 MiB | glibc only | 105 min, 10 GiB, `lto=false`, `codegen-units=64`, one job; one crate (`solidcore-kernel`) OOM-killed a 7 GiB build |
| glTF-Transform 4.5.1 | MIT | **Not obligation-free:** `@gltf-transform/functions` depends on `ndarray-pixels`, which requires `sharp`, whose optional native packages include prebuilt **libvips under LGPL-3.0-or-later** (14 such packages in the lockfile; one is installed per platform). It is dynamically loaded and only used by texture functions, but `npm ci` installs it unless optional dependencies are omitted | ~556 MB image including the Node base | Node 22 | `npm ci` with scripts disabled; no native build |
| meshoptimizer 1.3.0, gltfpack 1.3.0, Draco (`draco3dgltf` 1.5.9) | MIT; MIT; Apache-2.0 | Notice and licence files | npm packages; native `gltfpack` is a single binary | none | none |

Obligations arise on redistribution, not on use. This fork builds on its own VM and does not run the
upstream release workflow, so none applies today. If an image is ever published, the libvips (LGPL-3.0),
OCCT (LGPL-2.1), OpenCADStudio (GPL-3.0) and Blender (GPL-3.0) rows each need their own review
first. The research's own committed artifacts and their provenance are listed in the
[follow-up README](benchmarks/model-import/followup/README.md#fixture-provenance-and-licenses).

None of these becomes a mandatory dependency of the browser, the Next.js server or the MCP server:
each is reachable only through the contract, inside the isolation boundary in §9 of the contract.

## 3. Evidence this decision rests on

| Claim | Evidence |
| --- | --- |
| acadrust, OpenCADStudio→STEP→OCCT and OpenCADStudio→STL→three.js are all dimensionally correct on real AutoCAD solids, including one with two holed faces | FOLLOWUP §1.3: 0.0000–0.146 mm maximum deviation, 0 open edges, outward winding, volume within 0.16 % |
| **OCCT's tolerance parameter is a request, not a bound** | FOLLOWUP §1.7: at 0.1 mm / 20° the maximum deviation was 0.049–0.203 mm; the sphere reached 0.203 mm, about twice the request. At 0.01 mm / 5° it was 0.005–0.013 mm; at 1 mm / 30°, 0.47–0.91 mm. An earlier revision of this document said "≤ 0.1 mm on every fixture"; that was wrong |
| acadrust converts all 11 solid drawings and the corpus's one surface/mesh drawing; OpenCADStudio converts the 11 and not the other | FOLLOWUP §1.4, and the file-by-file tally in §1.1 above |
| An explicit tessellation tolerance is mandatory for acadrust | FOLLOWUP §1.6: one drawing took 22.7 s and produced a 32 MB, 1.12 M-triangle GLB at its default, and 0.59 s and 2.5 MB at 0.1 mm |
| acadrust's CLI flattens; its library API groups by top-level entity but not by block definition | FOLLOWUP §8.1: 57-solid drawing gives 1 node vs 59 nodes; a table block with four nested leg inserts gives one entity |
| STEP assemblies keep hierarchy, names, colours and pivots through OCCT | FOLLOWUP §1.7 |
| The production viewer decodes Draco, meshopt and KTX2; the upload preview and the storage validator are what block them | FOLLOWUP §4.1 and §8.3, from source and from a browser test |
| **Determinism is not demonstrated** | 109 repeated (case, output) pairs, 104 byte-identical, 5 not: acadrust on two multi-solid DWGs, Blender on the packed-texture fixture |
| Blender's unit error is the exporter not baking `scale_length`; a parent-empty fix works, including on animated rigs | FOLLOWUP §2.1 |
| A chained library link can lose its deepest object with no later diagnostic; hidden objects export | FOLLOWUP §8.4 |
| Master and delivery size is not a decode budget | FOLLOWUP §3.3–3.4: a 1 MB GLB crashed a browser; 200,000 nodes cost 2.1 s to parse; two 256 MiB uploads OOM-killed the container |

## 4. Remaining limits and blockers

- **Isolation gates everything** (contract §9). The harness now exists and has been run on this VM:
  the application container with nothing added fails eleven of the thirteen probes that can run (a
  fork bomb even stops the application's process); a restricted worker with one shared root and one
  uid fails the cross-job probes; two layouts that separate jobs pass everything that can run
  (contract §9.1). P11 (Blender's scripting entry points), the supervisor and the worker image do
  not exist yet, so **converter execution stays disabled** and the gate must be re-run on the real
  worker image first.
- **Mobile and real-device performance are unverified.** Every browser measurement was desktop
  headless Chromium with software rendering. No budget in the contract's mobile column may be
  presented as measured.
- **Determinism is unverified** for every route (contract §7.3).
- **Nested block hierarchy from DWG** is capped by acadrust at top-level entities. Whether
  OpenCADStudio's STEP route keeps DWG block nesting was not retested (rebuilding it costs 105
  minutes and nothing in the decision turns on it).
- **No XREF exists in the 318-file corpus** (confirmed with ezdxf's `is_xref`); external-reference
  handling is untested for every tool.
- **Dependency completeness cannot be proven from a file.** A chained Blender link that failed
  when authored leaves nothing behind.
- **Only curved surface types present in the corpus were tested from DWG** (planes and one cone).
  Spheres, tori, cylinders and splines were exercised through STEP, not through a real AutoCAD DWG.
- **KTX2, meshopt and Draco** are deferred and rejected at admission for new files; items already saved keep loading (contract §5.3).
- **The structural GLB validator** had three confirmed gaps and no unit tests of its own (node
  cycles, unknown required extensions, accessor `bufferView` never dereferenced); the first
  implementation PR closes them and adds the tests.
- Ground truth for a user's file does not exist; runtime fidelity checks are limited to delivery
  against master and, for Blender, a re-import comparison.

## 5. Implementation sequence

The first slice is scoped in
[MODEL-IMPORT-FIRST-IMPLEMENTATION.md](MODEL-IMPORT-FIRST-IMPLEMENTATION.md). After it:

1. **Isolation gate** (contract §9.2). The harness and a first result on this VM exist
   (`tools/import-isolation-gate/`); it must pass again against the real worker image, with P11,
   before anything below runs an untrusted file.
2. **OCCT adapter** (STEP only): smallest licence and build risk, and it exercises the whole
   contract: manifest, roots, budgets, report, failure codes.
3. **acadrust adapter**, with explicit tolerance and the entity-coverage ledger.
4. **Blender adapter**, with the unit fix, dependency reporting and hidden-object disclosure.
5. **Delivery steps** (quantize, dedup, reported resize and simplify) and delivery-vs-master
   fidelity.
6. **OpenCADStudio alternate**: deferred by owner direction; revisit only if a STEP master is wanted
   enough to carry its cost.
7. Deferred until the storage schema and viewer decoders change: Draco, meshopt, KTX2 (and tus for
   uploads).

## 6. Acceptance tests

Fixtures are the ones committed under `benchmarks/model-import/followup/fixtures/` or regenerated by
the scripts there; expected values are measured results from this research. Corpus drawings
(`TS1`, `Cone`, `example_*`, `ATMOS-DC22S`, `Surface`) are fetched from LibreDWG at the pinned commit
and are **not** redistributable fixtures (see the README).

| # | Test | Expected |
| --- | --- | --- |
| 1 | Tamper one byte of a dependency; add an unlisted file to `inputRoot`; put `../x` in a manifest path | `manifest_mismatch`, `manifest_mismatch`, `request_invalid`; no output in each case |
| 2 | OpenCADStudio explicitly on `2004/Surface.dwg` | `converter_output_invalid` (a zero exit code is not success); the same file through `acadrust` succeeds with 6,289 triangles |
| 3 | Blender on `dense-1m.blend` with a custom master ceiling of 500,000 triangles; on `texture-4k.blend` with an image-side ceiling of 2048 | `resource_budget_exceeded` listing the dimension, and **no file left under `output/`** |
| 4 | Any route whose requested tessellation would exceed a ceiling | Fails; `appliedTessellation` never differs from the request on a success |
| 5 | `TS1.dwg` through acadrust | 12 triangles, deviation ≤ 0.001 mm against the closed-form box, volume error ≤ 0.001 % |
| 6 | `example_2000.dwg` (two holed faces) through acadrust and through the STEP route | deviation ≤ 0.001 mm on both |
| 7 | `Cone.dwg` through acadrust at 0.1 mm | ≤ 0.1 mm (measured 0.036 mm). **Documented as a measured result, not a bound** |
| 8 | `sphere-r150.step` at 1 mm, 0.1 mm and 0.01 mm | ≤ 0.92, 0.26, 0.016 mm (measured 0.737, 0.203, 0.013 mm plus a 25 % margin); the report discloses that the 0.1 mm result exceeds the request |
| 9 | `ATMOS-DC22S.dwg` through acadrust | Flat route at 0.1 mm: 1 node, ≤ 3 MB, about 0.6 s, `hierarchy: 'none'`. By-entity route: a root plus 58 parts (59 nodes, measured at the default tolerance), `hierarchy: 'top-level-entities'` |
| 10 | `nested-blocks.dxf` through the by-entity route | One node; `hierarchy: 'top-level-entities'`; nothing implies nested structure survived |
| 11 | Coverage ledger on `example_2000.dwg` | No `unaccounted` entry for a visual-content kind |
| 12 | Blender `linked-main.blend` without its library; `chain-main.blend` | `review_required`, dependency `missing`, `eligibleForPublication: false`; the chain case reports `dependencyDiscovery: 'direct-references-only'` and **does not claim completeness** |
| 13 | Blender `visibility.blend`; `unit-cm.blend` | Warning naming 2 hidden objects included; normalization listed and size 0.4 × 1.0 × 0.3 m |
| 14 | Blender `geonodes-instances.blend`, `shapekey-subsurf.blend` | Warnings: instances exported only with explicit handling (288 triangles, not 0); morph targets dropped when modifiers are applied |
| 15 | Run each route five times on one fixture | Hashes recorded; the test does **not** require equality; `repeatability` stays `'unverified'` |
| 16 | Isolation probes 1–11 from inside the runtime; and the same converter outside it | All required results; `preflight` reports `isolation_unavailable` outside |
| 17 | Cancel a conversion that has detached a child with `setsid` | No descendant survives the grace period; `cancelled` |
| 18 | Each delivery GLB | Khronos validator 0 errors, the application's structural validator accepts it, and it loads with the **viewer's** loader configuration |
| 19 | Mobile budgets | **No test.** A real Android or iOS device is required; headless measurements cannot satisfy this row |

## 7. Corrections made in the cross-review

1. OpenCADStudio was described as a fallback for `SURFACE`/`MESH` input. The evidence is the reverse; it is now an explicit alternate (§1.1).
2. OCCT's default tier was described as "≤ 0.1 mm on every fixture". The sphere measured 0.203 mm; a tolerance is a request (§3, contract §5.3).
3. Added one versioned contract (manifest, read-only input root, attempt-scoped roots, limits, reports) shared with PR #34 instead of a second description.
4. Retention, cleanup and publication policy were stated as this document's concern in places; they belong to PR #34.
5. The master had no node ceiling and the source no byte ceiling. Both are now hard (contract §5).
6. "Same input gives the same output" was asserted. It is unverified, and 5 of 109 repeated pairs contradict it.
7. Draco was offered in the balanced profile. Its decoder default is an external CDN; it is withheld in v1.
8. glTF-Transform was listed as MIT-only; it brings LGPL-3.0 libvips through `sharp`.
9. The follow-up README called corpus-derived reference meshes "license-clear" and claimed byte-for-byte regeneration. Neither was verified; the meshes were removed from Git and the claims withdrawn.
10. The PR #33 description and three comments, and PR #34's notification, were posted as the literal text of a temporary file path (a tooling error). They were rewritten.
