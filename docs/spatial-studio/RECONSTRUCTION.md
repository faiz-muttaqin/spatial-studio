# Scan reconstruction: a posed RGB-D capture to a textured GLB

Status: 2026-12-17, first slice in progress. Goal: a room captured on Android becomes a textured GLB on
the server, which loads as the scan's reference layer, and an agent rebuilds the editable scene
against it. Measured basis: PR #55
(`RECONSTRUCTION-BENCHMARK-RESULTS.md` on its branch): Open3D TSDF fusion of posed RGB-D keyframes, no
model and no GPU, about 11 s per room on the production VM, aligned with the capture to a median of
1.5 mm. Out of scope: PromptDA, GPU engines, pose refinement.

The slice reuses what exists: the capture artifacts already on the server, the model import job and
staging path, the isolated slot worker, admission, review and publication into the workspace library,
and the scan node's model layer. It adds no service, queue or database.

## Audit: what a capture stores on the server

Every artifact, the capture manifest included, is content-addressed in `<db>.artifacts/<sha256>` on the
data volume (`PUT /api/artifacts/{sha256}`, hash checked on write). A project shows a capture through a
`scan` node whose `captureSession.manifestUrl` is `/api/artifacts/<manifest sha256>`. What the Android
companion writes (`ScanBundle.kt`, contract v2, [CAPTURE_CONTRACT.md](CAPTURE_CONTRACT.md)):

| What | Where | TSDF needs it |
| --- | --- | --- |
| RGB keyframes: JPEG, unrotated, long edge at most 1920 px, quality 90 | `rgb-keyframes` index artifact, one `image/jpeg` artifact each | Yes, for texture |
| Intrinsics per keyframe, scaled to the stored image | the `rgb-keyframes` index | Yes |
| Pose per keyframe: ARCore camera-to-world, column-major, OpenGL camera axes, plus `trackingState` | the `rgb-keyframes` index; frame `world` (`arcore-world`) | Yes, kept as given |
| Depth per keyframe: uint16 little-endian millimetres and uint8 confidence, with intrinsics scaled to the depth image | `depth-keyframes` index, two `application/octet-stream` artifacts each | Yes |
| Whether depth is raw or smoothed (`kind`) | each `depth-keyframes` entry | Yes, for provenance |
| Tracking segments | `device-motion`, inline trajectory with a `segment` per sample | Yes, frames of different segments are not one map |
| Planes: `horizontal-up` (floor, tables), `horizontal-down` (ceiling), `vertical`, with pose, extent and polygon | `plane-set` artifact | No; the room proposal uses them |
| Ceiling heights the person marked | `boundary-marks` (`height.source: ceiling-plane` or `typed`) | No |
| Device manufacturer and model | `metadata.device` | For a per-device depth factor, later |
| Feature points, sensors, light estimate | their streams | No |

### What was missing for TSDF fusion

1. **One input.** A capture is two to three artifacts per keyframe spread over the store, while an
   import job takes at most 64 files and 16 MiB (`IMPORT_LIMITS`, unchanged). The fix is a capture
   bundle (below): one file, with as many keyframes as fit, chosen evenly along the scan.
2. **Depth provenance in the contract.** The companion writes `kind: raw | smoothed` on every depth
   entry, but the contract and core's `DepthKeyframeSchema` did not list it. Added as contract v1.5,
   optional, so old bundles stay valid.
3. **A depth range factor.** Neither the capture nor anything else carries one: #55 fitted the iPad's
   (1.0174), and no Android device has been measured. It is an input of the reconstruction, recorded
   with the result; without one, depth is used as recorded.
4. **A runtime.** The worker image has no Python, Open3D or route for captures.
5. **Alignment.** #55 found the mesh 22 cm off when its GLB is re-centred and attached at the origin. The
   GLB must stay in the capture's world frame, so the scan node's own transform places it.

**Floor and ceiling planes need no change.** The companion configures ARCore with
`HORIZONTAL_AND_VERTICAL` plane finding and writes downward-facing planes as `horizontal-down`; the
first device scan ([DEVICE_TESTS.md](DEVICE_TESTS.md), 2026-11-25) recorded 15 upward and 5 downward
planes, the largest ceiling plane 19.1 m². `propose_room_from_scan` already reads both from the
`plane-set`. #55's finding (the unmodified room proposal got 24 of 24 synthetic rectangular rooms right
with the floor plane and none without, and L-shaped rooms need the ceiling plane as well) is met by
captures as they are. Not yet shown: how often ARCore finds the ceiling in rooms with plain
ceilings; that needs more device scans.

## The capture bundle

The source file of a reconstruction job, built on the server from a stored capture
(`packCaptureBundle`, `@pascal-app/core/capture`): a stored zip, extension `.scanbundle`, holding

| Entry | What |
| --- | --- |
| `bundle.json` | `{ format: "spatial-studio-capture-bundle", version: 1, captureManifestSha256, sessionId, keyframes, keyframesListed, keyframesUsable, depthRangeFactor }` (`CaptureBundleManifestSchema`) |
| `manifest.json` | The capture manifest, byte for byte as stored, so its hash is the scan node's manifest hash |
| `artifacts/<sha256>` | The `rgb-keyframes` and `depth-keyframes` indexes (and `device-motion` when it is an artifact), and the image, depth and confidence of every keyframe in `keyframes`, byte for byte |

- A keyframe is usable when it is tracked, has a pose and intrinsics, has a depth entry, and its
  artifacts are in the store. The others are listed with the reason (`not-tracking`, `no-pose`,
  `no-intrinsics`, `no-depth`, `artifact-missing`), never dropped silently.
- Of the usable keyframes, the largest number that fits the byte limit (and an optional maximum) is
  taken evenly along the scan, first and last included. How many were left out for size is reported.
- Nothing is rewritten: the stored indexes keep listing every keyframe, and `bundle.json` says which
  ones the bundle carries. The adapter checks every artifact against its name before reading it.
- The same capture and options give the same archive, byte for byte.

## The reconstruction route

`open3d-tsdf` in the existing isolated slot worker (`Dockerfile.import-worker`; adapter and checks in
`packages/mcp/src/imports/worker/README.md`). A `.scanbundle` job goes through the existing upload or
staging, queue, slot, admission, review and publication; nothing about the pipeline is new.

- **Runtime.** Debian's Python 3.13 and four wheels pinned by hash in their own builder stage: numpy,
  Open3D for CPUs, xatlas, fast-simplification (MIT, or BSD-3-Clause for numpy; their bundled
  libraries are listed in DEPLOYMENT.md). No PyTorch, no model, no GPU. About 378 MB more image.
- **Method.** #55's measured default: TSDF at 2 cm with the phone's poses, depth to 5 m, confidence at
  least 128, depth-jump pixels dropped; fragments dropped; 20,000 triangles when the profile allows
  reductions; a 1024 px atlas baked from the keyframe photos. The bundle's depth range factor
  multiplies every depth reading when there is one.
- **Output.** One master GLB in the capture's world frame (not re-centred), one node per provenance
  class (`measured`, `inferred`, `unknown`), the capture's session and manifest hash in the scene's
  extras. Every result is `review_required`: it is an estimate, and glass and mirrors are not handled.
- **Refusals.** A file that is not a bundle, or a damaged one, is `unsupported_format` with the
  reason; keyframes that cannot be used are counted by reason in the report's coverage; no surface is
  `converter_output_invalid`; over the master budget is `resource_budget_exceeded`.

Measured on a synthetic room (4 × 3 × 2.6 m, 36 keyframes of 160 × 120 photos and 80 × 60 raw depth,
a 291 KB bundle), natively on arm64 with 2 CPUs and 512 MB: 6.2 s, 386 MB peak, 20,000 triangles
(simplified from about 370,000), a 0.94 MB GLB that core's admission check and the item library
accept with the adapter's own figures, 53.4 m² of surface (the patches straight above and below the
camera are never seen), bounds within 4 cm of the room's walls, floor and ceiling. On this Mac the
amd64 image runs under emulation, where Embree, Open3D's ray caster, crashes on its first scene, so
the image test of this route (`slot-image.test.ts`) runs only on an x86_64 host such as the VM.

## Slices

1. This note, contract v1.5 (depth `kind`) and the capture bundle.
2. The reconstruction route above. Needs the isolation gate on the VM before it merges.
3. MCP tools to start the reconstruction of a stored capture and attach the published result as the
   scan's model layer.

## MCP tools

Registered where the MCP server has the editor's import store and the capture artifacts, as
`pascal-mcp` does ([MCP README](../../packages/mcp/README.md#scan-reconstruction-reconstruct_scan)):

1. `reconstruct_scan` packs a scan's stored capture with `packCaptureBundle` and hands it to the
   editor's upload store in the same process: the same job, staging, hash checks and handoff to the
   queue as an uploaded file, with the `balanced` profile. It returns the job and what was packed.
   The scene is not changed.
2. The worker fuses it; `get_import_job` follows the job and shows the review (bounds, triangles,
   warnings), and `publish_import_job` lists the model in the workspace library, as for any import.
3. `attach_scan_reconstruction` sets the scan node's `url` (its model layer) to the published model,
   after checking that the GLB's scene extras name this scan's own capture manifest. The scan's
   transform then places it, aligned with the capture's other layers.

The bundle is written by the MCP process into the shared `<db>.imports/` folder, where the editor's
worker and housekeeping read and delete it. That works if the MCP container writes the data volume
as the editor's user, as it already must for the shared scene database; not checked on the VM.

## What a real Android capture still has to show

- Real ARCore depth through the whole path. Everything here used synthetic or public data, and #55's
  ARCore figures come from a noise model.
- Whether ARCore depth has a fixed range factor per device model (frames of a wall at taped distances).
- Pose drift over a room, and keyframes from more than one tracking segment.
- The size of a real capture against the 16 MiB job limit: how many keyframes fit, and whether that is
  enough for complete walls.
