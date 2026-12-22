# Roadmap — P1–P4 required, P5–P6 optional

## P1 — foundation & editable space
- P1.0 Pin fork base, check dependency/asset licenses, Actions and upstream publish guards; install locked Bun and supported Node, run build/CI and VM smoke. Baseline failures documented, never mask.
- P1.1 Make one fixture room with dimensions, walls/slab/ceiling, doors/windows, lamps/furniture; verify 2D/3D, materials, save/load/export/undo. Run actual local MCP reads and edits; inventory tools/checkpoints. Audit existing WebXR plugin, capture layers and mobile renderer; distinguish immersive preview from room capture.
- P1.2 Define coordinate conventions, V2 provider contract, baseline/variant/lock authority, fixture strategy. Gate: fork runs, manual room round-trip, agent edits disposable scene, phone HTTPS test or explicit blocker.

## P2 — mobile browser capture
- P2.1 Lightweight same-origin scanner route, device capability probe, permissions, capture lifecycle, mobile fallback UX.
- P2.2 WebXR pose/depth where supported, optional synchronized RGB if allowed, otherwise separate photos; manual corner/dimension/opening/lamp marking. Bounded V2 evidence artifacts and reference layer preview; record tracking loss and confidence.
- P2.3 Import/export scan bundle, authenticated transfer to desktop, actual Android test and manual fallback. Gate: real room capture and photos + manual dimensions fallback both persisted. Browser-only is required; native companion conditional, same repo. P2N (active, owner priority): Android companion in `apps/android` with native ARCore capture (pose, planes, point cloud, depth, intrinsics, sensors) producing the same bundle as the browser ([CAPTURE_CONTRACT.md](CAPTURE_CONTRACT.md)); compare against Chrome WebXR on the same measured room; never a dependency for web deployment. P2N.2 adds orientation, true-north heading, opt-in geolocation, light estimate and barometer to the bundle; P2N.3 spikes live telemetry (bridge events vs a loopback WebSocket). See [SENSING_RESEARCH.md](SENSING_RESEARCH.md).
- No automatic RGB-only AI reconstruction in MVP; explicitly assisted workflow.

## P3 — recreate space
- P3a: baseline/variant persistence, revision checks and granular locks on common authority; test UI/CLI/MCP, batch/import/parent/delete/restore bypass paths, rollback and concurrency. Can start after P1.
- P3b: plane fit, polygons, nonorthogonal walls, dimension correction, opening and fixture review, finish color and photo texture assignment, canonical scene import. Draft capture phase: every recorded signal stays as evidence, the agent proposes elements with their evidence and confidence, the user verifies each before it enters the baseline. Site latitude, longitude and true north from a capture (user-confirmed) drive the existing daylight sun position for the capture date. Preserve evidence and uncertain attributes.
- P3c: two connected rooms with common frame or manually aligned doorway anchors; validate heights/adjacency/closed boundaries. Multi-floor P5. Gate: as-built editable, evidence survives, ground-truth measurements reported. Unknown thickness/substrate/roof not fabricated.

## P4 — AI redesign and MVP release
- P4a: audit MCP and CLI contracts/skills; add missing read/permission/variant/measurement tools, safe typed writes once P3a authority exists. Reuse agent operations and renderer.
- P4b: extend skills for spatial inspection, interior layout, material/light preview, relational furniture placement, collision/clearance/door access and rendering review. No model training.
- P4c: agent reads scan-derived scene, creates two variants, places/moves furniture, changes permitted finishes, checks/iterates/renders/saves. User manually edits variant; original baseline and locked properties unchanged. Local MCP first; authenticated remote later if verified. Gate: replayable demo, zero unauthorized mutations and verified round-trip, no cost engine.

## P5 — optional advanced reconstruction
Multi-view AI (MapAnything or alternatives), metric scale checks, automatic openings/object/material recognition, advanced texture projection, registration/loop closure, multi-floor and optional native providers where needed. GPU separately profiled; license weights. No automatic inferred data treated as measured.

## P6 — optional advanced simulation
Daylight preview, quantitative Radiance if justified, complex roofs, performance profiling and WASM/WebGPU only if measured bottleneck. Visual lighting not lux. Costing remains out of scope.

### Visual realism workstream (owner direction 2026-12-22)

Follow [VISUAL_REALISM.md](VISUAL_REALISM.md) for R0–R5: baseline/capability and headless parity audit; surface/material fidelity and agent access; botanical detail/alpha masking; direct/indirect lighting, PCSS/GTAO/emissive/bloom; atmosphere/particles, planar reflections and flow fields; optional photo-mode rendering. Reuse existing Pascal viewer, Nature and Environment plugins before introducing new mechanisms. R0/R1 can support P4b/c; remaining high-cost effects are incremental P6 work, not new MVP capture gates. Each slice must have matched-camera visual evidence, semantic/lock checks, desktop/mobile GPU cost and fallback behavior; implement agent-visible controls through existing shared contracts only after capability verification. Do not mark a feature done from this plan alone.

## Reusable objects and interaction

Follow the [workspace items tracker](OBJECTS.md) alongside P4. Begin with shared assets and existing placement tools. Evaluate motion and carrying after placement survives reload.

### Model import (owner direction 2026-12-17)

Source of truth: [converter contract v1.0](MODEL-IMPORT-CONVERTER-CONTRACT.md), [decision](MODEL-IMPORT-CONVERTER-DECISION.md), [first implementation](MODEL-IMPORT-FIRST-IMPLEMENTATION.md) and [lifecycle](ASSET-IMPORT-LIFECYCLE.md). Small PRs, each with tests, an independent review, green CI and recorded evidence. Byte limits stay unchanged and untrusted conversion stays disabled until the real worker passes the full isolation gate.

1. **Done 2026-12-17.** Isolation gate harness (#36, three runs of the fixed harness on the VM) and contract schemas with hardened GLB admission (#37, loader allocation gate met after four independent review rounds), plus `bun run verify` for local CI (#35).
2. **Done 2026-12-17 (code).** Native streaming `PUT` upload with single-use capability tokens, early authentication, proxy exclusion and the handoff to `queued` (#42, on the shared contract #41).
   - **Nginx:** the dedicated upload location with request buffering off is applied on the VM (#47).
3. **Done 2026-12-17.** Durable SQLite queue, managed storage housekeeping and the worker supervisor (#43). The editor's Node server runs the worker loop and reconciler (#48); `PASCAL_IMPORT_WORKER=off` turns them off.
   - **Conversion is disabled:** the only runner refuses, so a queued job ends `failed(isolation_unavailable)`.
   - **Gate for real conversion:** the isolation gate passed again on the real worker image, with P11.
4. Converter adapters one at a time: acadrust, OCCT, Blender, then glTF Transform for the output stage. OpenCADStudio, tus, Draco, meshopt and KTX2 are deferred.
5. Validation, preview, publication, retention and cleanup.
6. MCP and editor UI on the existing asset library. **Started 2026-12-17:** MCP tools to declare, read, cancel and reissue imports (#49). Still to come: the editor's import screen, and publication into the library once conversion and review exist.
7. Integrated benchmark: upload, verify, queue, convert, validate, preview, publish, place through MCP, reopen, clean up; with latency, CPU, RSS, cgroup memory, disk amplification, fidelity, browser and Android figures, commands, fixture hashes, versions and the commit SHA.

## Parallel work
P1 -> P2, P3a, P4a(read only). P2 -> P3b; P3a + P3b -> P3c; P3 + P4a -> P4b/c. P2N runs in parallel with P2.1 on the shared contract, not blocking web. P5/P6 after MVP. Separate downstream PRs, keep shared contracts stable. Integrator handles schema/merge and updates STATUS. Never merge unverified code.

## Tests and targets
Use upstream bun run ci (check, i18n, skills, types, tests, build, render bundle, smoke), focused tests and real-device acceptance. Synthetic rooms rectangle, L, oblique, occlusion/blank walls, openings, connected rooms and varying ceiling. Private real captures stay outside Git. Proposed targets only: simple-room wall lengths <=5% raw and <=2% after measured correction, ceiling/opening error <=10cm, valid closed boundaries, zero locked edits, unchanged baseline, semantic save/load and deterministic undo, no mandatory GPU. Record device/OS/browser, sample counts, failed cases and raw vs corrected accuracy.
