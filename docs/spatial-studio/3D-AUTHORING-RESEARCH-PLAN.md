# General-purpose 3D authoring and cross-device sharing — research PR plan

Status: proposed 2026-12-17 — research only; no architecture selection, feature implementation, or measured results yet.
Audit baseline: [fork main dcb7f4f0](https://github.com/faiz-muttaqin/spatial-studio/commit/dcb7f4f0e97a06c492c1409908dd3d18e1dc28a1) (PR #37). Each execution must pin its own actual base and report baseline drift. This plan does not reopen the approved model-import decision.

## 1. Product question and scope

Can a user create or import an arbitrary 3D object (not just a building or room), keep its editable source, and share a URL that opens the same published revision in a browser on desktop, Android, iPhone and tablet, without requiring the recipient to install Blender? Can that object be reused at its real scale in the existing Spatial Studio editor and by MCP agents?

Separate four capabilities that are easy to conflate:
- **View**: orbit, pan, zoom, inspect size/materials, optionally play an existing animation. No authoring app required.
- **Edit an instance**: position, rotate, dimension, material, duplicate, undo inside a Spatial Studio scene. Existing scene authority stays canonical.
- **Author geometry**: create primitives and modify vertices/edges/faces, extrude, bevel, apply boolean, UV/material and pivot; preserve the editable representation and undo. Parametric CAD, rigs and sculpting are distinct specialist workflows, not implied by mesh editing.
- **Capture**: scan an object or room, preserve observations, reconstruct an explicit draft, then publish a suitable derivative. A scan/splat is not necessarily an editable mesh.

Cross-device viewing is the required research target; full touch-based authoring on every phone is a separate hypothesis. Single-editor autosave and conflict handling are candidates; simultaneous multi-user geometry editing, complete Blender parity, a marketplace, remote Blender desktops, new production services, and broad scanner redesign are out of scope for the first slice. No proprietary UI clone or copied proprietary assets.

## 2. Audit first — existing contracts and reuse

Read AGENTS.md, DECISIONS.md, the [downstream charter](README.md), [roadmap](ROADMAP.md), [status](STATUS.md), [workspace items](OBJECTS.md), [converter contract](MODEL-IMPORT-CONVERTER-CONTRACT.md), [first implementation](MODEL-IMPORT-FIRST-IMPLEMENTATION.md), [lifecycle](ASSET-IMPORT-LIFECYCLE.md), and wiki pages on node definitions, viewer isolation, agent surfaces and scene runtime.

Confirmed by initial document audit (not a runtime test):
- #32 introduced the shared GLB/STL workspace library; the existing placement, library, rendering and MCP mechanisms are the baseline.
- #33 and #34 researched source-preserving conversion and upload/queue/storage lifecycle. #36 measured isolation layouts; #37 hardened admission and added converter contract schemas. Keep 16 MiB limits and current required-extension restrictions; no untrusted conversion until the approved real-worker isolation gate including P11 passes. Do not re-run expensive adapter research without a new unanswered question.
- Existing architecture treats buildings as a semantic scene graph; it is not a universal mesh-format document. Keep E-001, E-002, E-003, E-007, E-010, E-016, E-018 and T-001. Avoid a duplicate spatial scene authority, runtime Three.js imports in core, or a new plugin manifest.

Agent A must trace actual code, not just the above docs:
1. Identify where item IDs, immutable bytes, source/derivative metadata, dimensions, transforms, thumbnails, revisions, undo, scripts and material slots live. Locate current schema, storage, authorization, editor, published viewer and MCP entrypoints with file + symbol + commit.
2. Inventory built-in geometry/script authoring and existing placement/hosting/snapping; distinguish compiled static items from editable recipes and independent instances.
3. Trace browser project open, save, publish, URL, auth, item fetch/cache, download and unlist paths. Determine whether object-only projects, version-pinned links, permission scoping and mobile rendering already work; do not assume they do.
4. Exercise a disposable fixture via editor and MCP: create or upload a small admissible asset, find/place it twice, edit one instance, undo, save/reopen; exercise a recipient viewing path if one exists. Record actual behavior and known gaps.
5. Read build/test configuration and existing benchmark outputs; establish baseline CPU, RSS, browser time and regressions. Do not modify existing production contracts while auditing.

Deliverable: AUDIT.md with a reuse/gap map, verified links, commands and baseline results; mark each claim observed in code / actually tested / unverified.

## 3. Alternatives to compare (no preferred vendor selected)

| Candidate | Role / hypothesis to test | Question |
| --- | --- | --- |
| Existing Pascal/Spatial Studio + existing procedural recipes, Three.js/R3F | Baseline, minimal extension | Can bounded object authoring and a reusable share view meet the tasks without a second geometry engine? |
| [Blender](https://docs.blender.org/manual/en/3.0/addons/import_export/scene_gltf2.html) + source-preserving GLB publish | Desktop authoring control, browser viewing | Highest useful fidelity and lower engineering cost? What editing intent is lost in GLB, and how does a revised .blend reach the same asset identity? |
| [ThreeMesh](https://github.com/theshanergy/threemesh) | Browser mesh authoring candidate | Topology, parametric dimensions, serialization, undo, mobile, export fidelity, license and maintenance. |
| [Mesh Editor](https://peer2p.github.io/mesheditor/index.html) | Browser mesh authoring / embedding candidate | Can it be built from pinned source and integrated or isolated? Test actual capabilities, touch, dependency/license fit, agent interfaces, performance. |
| [Blockbench](https://github.com/JannisX11/blockbench) | Low-poly authoring reference | Test fixtures against its actual feature set. GPL-3.0 noted on repo; review obligations before reuse, no copying into MIT packages by default. |
| [Spline](https://spline.design/3d-design), [Onshape](https://cad.onshape.com/help/Content/Collaboration/share_documents.htm) | External UX/reference for sharing and specialist CAD | Document actual share/export/edit boundaries from public docs or approved test accounts. Not a code adoption candidate without license/access review. |
| [Google model-viewer](https://github.com/google/model-viewer/tree/master/packages/model-viewer), existing viewer, Khronos sample viewer (see [glTF registry](https://registry.khronos.org/glTF/)) | Independent viewing comparators, not geometry editors | Test which viewer best meets share, fidelity, loading, accessibility and compatibility requirements. |

Agent B may add maintained alternatives (including browser CAD, independent mesh kernels or embedded editors) when a concrete gap justifies them. Compare integration strategies (extend existing, separate self-hosted authoring surface, external author + internal publishing; optional external-only collaboration comparator). Do not assume a browser renderer is a mesh editor. For each entry pin commit/version/date, license file/dependencies/assets and redistribution obligations, build steps, supported formats, storage model, issues/releases, independently reported successful usage and failures (not stars alone), cost/hosting/privacy/lock-in. Triangulate claims from primary docs, actual execution and user issue evidence. Unavailable account, device or build is BLOCKED with reason, never a fabricated fail/pass. Paid SaaS, data upload, new access and GPU purchases require owner authorization. No unknown third-party code in the app.

## 4. Source vs delivery — test a reversible lifecycle

Working hypothesis, not yet a schema: one model identity with immutable source revisions and independently generated, validated delivery derivatives linked by hashes and provenance. Native source could be .blend, a browser document or a future CAD recipe; preserve it as source, not as a silent lossy conversion. [glTF](https://www.khronos.org/gltf/) is a runtime interchange/delivery format, not proof of retained modifiers, topology history, rig controls or CAD constraints.

Test source upload/create → editable save/reopen → publish a bounded GLB → open a revision URL → edit the source → publish revision 2 → old URL still resolves its intended revision → reuse either revision in two independent projects → undo/reopen. Clarify copy vs linked instance and explicit update semantics. A new source revision must not silently alter existing projects. Verify units, coordinate conventions, up axis, pivot, hierarchy/subparts, bounds, normals, UVs, texture/material slots, alpha, animation and unsupported features; record loss per field rather than claiming generic round-trip fidelity.

Evaluate private/invite or explicitly shared view-only links, revision pinning, revocation, view vs edit/download policy, cache isolation, asset endpoint authorization, ID guessing and cross-project access. Default private; no real data, public bucket, or new access mechanism during research. A share link must not expose native source files or unrelated scenes by accident; browser delivery bytes of a viewed asset cannot be promised non-downloadable. Test concurrent revision edits and network interruption/retry, no silent overwrites. Reuse existing auth, storage and approved import/admission; source capabilities beyond that contract are proposals only.

## 5. Reproducible benchmarks

Agent C creates original synthetic/CC0 fixtures and a common harness under the proposed `docs/spatial-studio/benchmarks/3d-authoring/` (scripts, manifests, raw results, reports). Keep test-heavy experiments isolated, no product runtime dependency. Include fixture generator, hashes, dimensions, topology/material/animation truth, licenses, expected outputs and feature support per candidate; do not redistribute unlicensed examples.

| Fixture | Task / expected evidence |
| --- | --- |
| F1 dimensional box / shelf with 3 subparts | Primitive, numeric scale, group, pivot, material, duplicate, undo/redo; compare bounds to known values. |
| F2 chair or lamp hard-surface | Vertex/edge/face operations; extrusion, bevel, union/subtract (if supported), UV/material; check invalid faces, topology/holes, normals and undo. |
| F3 curved/organic object | Import/edit an actual mesh; compare shape with a reference; separate mesh editing from sculpting. |
| F4 textured PBR item | Multiple embedded textures, UVs, alpha, color/roughness/metalness; controlled lighting/camera and visual comparison. |
| F5 hinged assembly | Multiple named parts and pivots, clip playback if supported, preserve hierarchy and part transforms on reopen/republish. |
| F6 scale / stress | 10k/100k/1M triangle candidates, bounded texture sizes and repeated instances; record actual admitted tiers and expected refusal where limits are exceeded, not a reason to bypass them. |
| F7 hostile/invalid + rollback | Truncated GLB, external references, malformed huge declarations, invalid auth and stale revision; refuse safely, no leaked data or mutation, old asset still loads. Reuse existing admission tests. |
| F8 scan-derived item (optional) | Consented local / synthetic RGB-D or photogrammetric mesh; scale and cleanup, editable derivative, preserved evidence, no fabricated geometry. |

Fixed workflow: create/import → 5 named edits → undo/redo → save → close/reopen → export/publish → receive link in clean browser → inspect → optionally edit a new revision. Run equal steps across feasible alternatives with actual failure/unsupported reasons. Record CPU/GPU/OS/RAM/browser/driver, exact revisions and configuration, network, cache state, timed operation definitions, sample counts (at least 5 cold and 5 warm runs per supported viewing tier; 3 authoring/round-trip trials, report learning effects and manual corrections). Record raw values and median/p95 with sample count; small-n p95 is descriptive only. For heavier stress report crash / OOM / GPU context loss, abandoned trials and timeout. Measure time to first interactive model, transfer bytes, parse/render, CPU/RSS/JS heap where instrumentable, frame time and edit interaction latency, GPU memory if measurable (or unavailable), undo/reload, visual and geometric fidelity, source/derivative bytes, build and hosting cost. Set identical camera, lighting, DPR/render resolution, network preset and viewport; record variations. No performance claim from screenshots or emulator-only runs.

Device matrix: desktop Chrome + Firefox, macOS/iPhone Safari when hardware available, Android Chrome (owner's Samsung first; lower-tier phone if available), tablet touch. Real-device viewing and gesture evidence is separate from Playwright/emulation. Test portrait/landscape, orbit/pinch/pan, small screens, no GPU acceleration, context loss, interrupted download, offline/unavailable fallback (thumbnail/message; offline editing not a requirement). Test at least one automated desktop and one actual Android for selection; absent iOS/tablet coverage is an explicit gap, not universal device support.

### Proposed acceptance thresholds — calibrate from baseline before ranking

Targets below are hypotheses for the simple supported fixtures, not measured claims or changes to import limits.

| Gate / metric | Proposed test |
| --- | --- |
| Validity & safety (hard gate) | Current admission pass for all published test derivatives; malformed/over-budget/unauthorized input rejected. Zero unauthorized or unrelated writes; saved existing assets still open. |
| Persistence (hard gate) | All required F1/F2 supported edits survive undo/save/reopen and supported native edits remain editable; exact revision/source hash and asset binding; no silent loss or overwrite. |
| Size/fidelity | Known dimension error <= max(1 mm, 0.5% of dimension) for F1/F2 without manual scaling; compare hierarchy, pivots/material maps and image metrics. No silent dropped feature within declared scope. |
| Sharing (hard gate) | Clean browser opens the intended revision with correct permissions and no authoring install, Android real device checked; revocation and cross-project tests pass. No universal-device claim until matrix covers it. |
| Performance | Initial target for an admissible <=5 MiB F1/F4 derivative: interactive <=3 s desktop / <=5 s Android over a fixed 20 Mbps, 50 ms RTT preset; median steady orbit >=30 fps on test Android. Record frame-time p95, network real-device runs, failure and resource values; calibrate and publish revised target with reason before comparison. |
| Integration | Existing scene, viewer and MCP workflows pass focused verification and required CI; no new engine on a viewing-only path unless benefits are measured. |

## 6. Capture-to-model research interface (separate optional workstream)

Existing [algorithm study](ALGORITHM_STUDY.md), [capture contract](CAPTURE_CONTRACT.md), [device log](DEVICE_TESTS.md) and [glass notes](GLASS_AND_MIRRORS.md) already own room scanning. Reuse rather than fork them. Agent D may benchmark scan-derived objects/rooms as sources for authoring without delaying the sharing baseline. Audit ARCore pose/intrinsics/depth + confidence, RGB photogrammetry/multi-view depth, plane/outline fitting, semantic detection, manual tape/laser references, and optional external calibrated USB-C RGB-D. Compare current pipeline, SceneView/ARCore samples, RTAB-Map/Open3D, RoomFormer or Depth Anything alternatives where applicable; verify each specific version/weight license, resource budget and actual outputs before adoption. RoomPlan/Polycam may be controlled external references only if access/hardware is available. RF/sonar are experimental observations, never a substitute for known boundary measurements.

For simple rectangular and oblique rooms, blank walls/occlusion, large glass/mirrors and one known-dimension object, capture on the same measured scene and repeat at least 3 times with recorded device, lighting, position and tracking. Ground truth by independent tape/laser plus human annotated physical boundary; report wall/ceiling/opening dimensional MAE and max error, drift, coverage, false outside geometry, glass-boundary failure and corrected vs raw results; use object dimension/surface deviation and topology cleanup time for F8. Compare automatic vs manual marked boundary, with/without depth and, if available, external sensor; do not call a synthetic-only test a room scan. Existing roadmap targets remain the reference; measurements, observations, inference and unknowns stay separate, user verifies draft before adding to baseline. Private images/captures and addresses stay outside Git. Deliver separate report and explicit blockers, including unavailable hardware. Any additional scanner changes require another narrowly scoped PR.

## 7. Execution order and owner responsibilities

Each workstream is a future agent task, not a claim that agents have already run. Parallelize read-only audit, independent research and fixture preparation; isolate experiment branches from current model-import implementation. Use one coordinator to reconcile assumptions; no parallel writes to shared contracts.

| PR / phase | Work and deliverable | Dependency / gate |
| --- | --- | --- |
| This PR (P0) | Plan, links and decision gates only | Draft for scope review; no production changes |
| P1 audit | Agent A: AUDIT.md, baseline behavior, implementation map and tests | Pin fork SHA; failures recorded |
| P2 alternatives | Agent B: alternatives matrix, build logs, license/issue evidence and small prototypes outside app | Can run with P1; use same fixture spec |
| P3 benchmark | Agent C: generated fixtures, harness, raw data, test matrix, compared browser/device results; optional Agent D scan sources in independent PR | P1 baseline + P2 runnable options; security/format gates |
| P4 independent verification | Reviewer unfamiliar with implementation reproduces representative results from clean checkout; inspect source, negative controls, failed runs and untested claims; rerun discrepancies and record fixes | P3, no blocking findings; no cherry-picking results |
| P5 decision | Coordinator writes ADR with scored alternatives, tradeoffs, costs, constraints, fallback, migration/no-change alternative, implementation PR sequence and outstanding risks | Owner approves after evidence; no selection solely by popularity |
| P6 implementation (future) | Small PRs for chosen bounded authoring/publish path with tests and rollout/rollback. Add only necessary schema/permission changes explicitly; preserve existing assets and existing converter gates | P5 approval, independent code review and green CI for each |

Research score (after hard gates): cross-device share/fidelity 25%, authoring fit/editability 25%, integration/maintainability 20%, performance 15%, operating cost 10%, agent/MCP usability 5%. Use documented 0–5 rubric (0 unavailable/failed, 3 meets reference tasks, 5 demonstrably exceeds); label unknowns rather than guessing, do not score an incomplete required gate as passing. License, privacy/authorization, existing scene integrity and supported target hardware are non-compensable gates. Publish sensitivity to weights, rejected options and evidence gaps. If minimally extending existing library + Blender meets most requirements, recommend that route before investing in a full mesh editor; if browser authoring is valuable, prove independent editability with a small prototype first. Owner chooses final scope.

## 8. Handoff, evidence and stop rules

Proposed research directory: docs/spatial-studio/benchmarks/3d-authoring/ with README, AUDIT.md, ALTERNATIVES.md, FIXTURES.md, scripts, results/<date>-<sha>-<device>, REPORT.md, REVIEW.md and DECISION.md. Each run: command, exit code, pinned SHAs, env/device details, checksums, logs, expected/actual, PASS/FAIL/BLOCKED/NOT RUN and reproduction steps. Keep large/private inputs outside Git; use fixture generators or exact checksums and acquisition instructions. No room photos, addresses, credentials or production data. No prod deployment or unsafe converter execution; no automatic paid resource provisioning or external upload. Use disposable copies, bounded processes and cleanup.

Future agents fetch main and run the repo-prescribed `bun run verify` and relevant focused checks when environment allows. Follow repo's PR template, independent review and green CI; no claim based on tests not run. Report CI and real-device blockers rather than waiving them. Update STATUS.md after each actual research PR with testing evidence and next handoff. A decision is ready only when baselines, alternatives, reproducible comparisons, failure modes and review results are recorded; otherwise return with the precise missing evidence and a narrower proposal.

Before implementing, owner must agree on the minimum authoring scope (view everywhere vs edit everywhere; mesh vs CAD/complex animation), the supported device tier, share permission model and choice of integration strategy. This PR proposes how to decide, not the decision itself.
