# Import worker: supervisor and runners (phase 3)

**Conversion is disabled.** The only runner in this build, `REFUSING_RUNNER`, fails every attempt
with `isolation_unavailable` (converter contract §9). No converter runs until the real worker image
passes the complete isolation gate, P11 included, on the deployment runtime, and a reviewed runner is
added in its own pull request.

## The setting

`PASCAL_IMPORT_CONVERSION` is off when unset. `selectRunner` returns the slot runner only when it
is `enabled` **and** `PASCAL_IMPORT_SLOT_IN` and `PASCAL_IMPORT_SLOT_OUT` name the slot's two
directories (both absolute, distinct). `enabled` without them keeps a refusing runner whose reason
says so; off keeps `REFUSING_RUNNER`. A value it does not accept (anything but unset, `disabled` or
`enabled`; one slot directory without the other; a relative path) stops start-up. **Enable it only
once the worker image has passed the isolation gate with P11 on the VM and the Compose changes in
DEPLOYMENT.md are applied.**

A runner says whether it `converts`. The refusing runner does not, so the queue reserves no disk
for its attempts.

## Supervisor (`supervisor.ts`)

`superviseAttempt(queue, lease, runner, signal, options)` runs one leased attempt to an outcome:

1. Rebuild the `SourceManifest` from the recorded source files (`source` is the primary entry) and
   check it against `import_jobs.manifest_sha256` (`manifest_mismatch`).
2. Build the `ConversionRequest` from `@pascal-app/core/import-contract` (`request_invalid`).
3. Create `attempts/<attempt>/{input,scratch,output,logs}` and write `request.json` read-only.
4. Mark the attempt running, then ask the runner's preflight (bounded, 60 s by default). Not `ok`,
   no answer, or a malformed report ends the attempt with `isolation_unavailable`. With the
   refusing runner this is where every attempt stops, before any user file is copied. A cancel
   during the preflight or the staging ends it before the converter starts.
5. Stage the input: copy each source to `input/<manifest path>` (built with the contract's
   `attemptInputPath`), verifying every byte, then make `input/` read-only (files 0440,
   directories 0550). This is the one place a manifest path reaches the disk, as the contract allows.
   Then check the lease again: the preflight and the staging can outlast it, and nothing starts on a
   lease that is gone.
6. Start the converter, enforce `wallTimeMs` (`timeout`), stop it on cancel, a lost lease or a
   shutdown. Whatever ends the run, a normal exit included, the whole tree is then stopped
   (`RunningConversion.kill`: SIGTERM, a grace period, SIGKILL, and wait until nothing of the tree
   is left), because a descendant can outlive the converter. If that stop cannot be confirmed, the
   attempt is not recorded as ended (`processEnded: false`), so housekeeping keeps its directory
   for the abandoned-attempt grace period.
7. Collect `result.json`, read once through a descriptor that does not follow links and within
   4 MiB, so what is hashed is what is parsed: schema, echo of job, attempt and manifest, every
   output's size and hash against the disk (no links), totals within `outputBytes` and `logBytes`.
   A non-zero exit or a signal is `converter_crashed` whatever `result.json` holds; a zero exit
   with no result is `converter_output_invalid`. `logs/` is walked iteratively, never through a
   link, within 8 levels, 5,000 entries, 1,000 files and `logBytes` (`resource_limit_exceeded`
   past any of them); names the queue cannot record are left out (housekeeping removes them).
8. Review the outputs ([`../review`](../review/README.md)): every model output is admitted with
   core's hardened GLB check, a refused one failing the attempt; each admitted model is drawn to a
   preview by the worker's `preview` renderer, if it has one, else recorded missing; and
   `review.json` records both. Only then can the job reach `review_ready`.

Limits are the contract's process limits, at most its maxima. The supervisor enforces wall time,
output and log bytes itself; memory, CPU, PIDs, open files and bounded scratch belong to the runner's
sandbox (a tmpfs, the container's limits), which is the only place they can be enforced.

## Loop (`loop.ts`)

`ImportWorker` runs a full reconcile at start and hourly and a recent one every minute (a clock
that steps back counts as due), and runs one attempt at a time: claim, renew the lease every quarter
of it, supervise, complete, tidy the job's directory. Reconcile and claim fail independently: an
error in one is reported (`onError`, `onReconcile`) and never stops the other. A cancel or a lost lease
stops the converter's process tree; the attempt is then recorded as ended. `stop()` stops the running
attempt and leaves the job to its lease, so the next reconcile requeues it. The editor's Node server
runs the loop, one per process (`apps/editor/instrumentation.ts`, `apps/editor/lib/import-worker.ts`);
the MCP server does not. `PASCAL_IMPORT_WORKER=off` keeps it from starting.

`process-group.ts` is the building block a real runner can use to stop a tree. It is not enough on
its own for an untrusted converter, and a real runner must close both gaps:

- a descendant that calls `setsid` escapes a process group (gate probe P9), so the runner must also
  sweep by the attempt's uid or restart its slot container;
- the wall time is the supervisor's timer, so a converter outlives a supervisor that dies; the
  runner must enforce `wallTimeMs` by a means that does not depend on the supervisor (the sandbox's
  own limit, or the slot's restart). Housekeeping's abandoned-attempt grace relies on that bound.

## Slot runner (`slot-runner.ts`, `slot/`): slot per worker

`createSlotRunner({ slot })` is the runner for the layout the owner chose on 2026-12-17 (converter
contract §9.1, slot per worker). The editor's worker selects it only when conversion is enabled and
the slot is configured (above); otherwise jobs keep failing `isolation_unavailable`.

A slot is two volumes that the worker container and the editor both mount:

| Volume | Editor     | Worker                            | Holds                                                                                                |
| ------ | ---------- | --------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `in`   | read-write | `/slot/in`, read-only             | `epoch.json`, the liveness FIFO `alive-<epoch>`, `request.json`, `input/`, `go.json`, `cancel.json`  |
| `out`  | read-write | `/slot/out`, a size-bounded tmpfs | `ready-<epoch>.json`, `heartbeat.json`, `scratch/`, `output/`, `logs/`, `result.json`, `status.json` |

`request.json` sits in `in`, not beside `result.json`: the contract wants it read-only to the
adapter, and only a read-only mount makes it so when the converter and the worker's PID 1 share a uid.

**One generation, one job.** The worker's PID 1 (`slot/entrypoint.ts`, bundled into the image)
waits for an epoch, announces it (opens the FIFO for reading, writes `ready-<epoch>.json` with its
self-check), runs the one job a `go.json` hands it with a fixed argument vector from the image's
route table, stops the converter's whole tree, writes `status.json` and exits. As the namespace's
init, its exit ends every process left in the container, `setsid` descendants included; the restart
policy starts the next generation. A converter cannot kill or stop PID 1 (the kernel drops SIGKILL and
SIGSTOP sent to init from inside its namespace) and cannot trace it or read its `/proc` files (node
is execute-only in the image, so PID 1 is not dumpable).

**Liveness without a socket.** The application creates the FIFO in `in`; PID 1 holds it open for
reading and never reads. Opening it for writing without blocking fails with `ENXIO` exactly when no
process holds it, so "the generation is gone" is a fact the converter cannot fake: it can only hold
the FIFO longer, and it dies with PID 1. The runner wipes and reuses the slot only after that.

**The steps of an attempt.**

1. Preflight: if a `go.json` is still in `in` (a process died mid-attempt, or a stop was not
   confirmed), write a cancel and wait until the FIFO has no reader; then, unless an idle generation
   already announced the current epoch, wipe both volumes (every directory is made the owner's again
   and moved up before it is emptied, so mode 0000 directories and trees deeper than a path are
   removed), create a fresh FIFO and publish a fresh epoch, and wait for the ready file. The report
   joins the worker's self-check (`WORKER_SELF_CHECKS`) with the runner's own (`slot-owner`: the
   process owns both volumes, so it can always wipe them; `slot-bounded`: `out` is a tmpfs no larger
   than scratch, output and log bytes plus 8 MiB). Every check is required by default.
2. Start: copy the attempt's `request.json` byte for byte and every manifest entry (size and
   SHA-256 checked again) into `in`, then write `go.json` with the generation's boot id, a start-by
   time and a deadline (wall time, grace, 5 s).
3. Run: the worker stops the converter at the deadline on its own, so the wall time holds even if the
   application has died. A cancel is `cancel.json` in `in`: SIGTERM to the converter's group, the
   grace, SIGKILL, a sweep of every other process in the namespace, `status.json`, exit.
4. Collect, once the FIFO has no reader: `result.json` (cut to one byte past the supervisor's 4 MiB,
   so it is refused for its size), regular files under `output/` when they total at most
   `outputBytes`, and regular files under `logs/` within `logBytes` and the supervisor's walk bounds.
   Logs past a bound become one note of `logBytes + 1` bytes, so the supervisor records
   `resource_limit_exceeded`; outputs past their bound are not copied, a note says why, and the
   supervisor finds them missing (`converter_output_invalid`). Links and other non-regular files are
   never copied. Then the slot is wiped and a fresh epoch published for the next generation.

The worker reports how the job ended (`exited`, `timeout`, `cancelled`, `no-route`, `refused`); the
runner turns it into the exit the supervisor reads. A format the image has no converter for is exit
127 with the reason in `logs/worker.log`.

## Blender adapter (`slot/blender/`)

The route for `.blend` under `auto`, Blender 5.0.1 from the official release (pinned by SHA-256),
started with a fixed argument vector:

    /opt/blender/blender -b --factory-startup -Y --offline-mode --threads 2 --python-exit-code 1
        --python /opt/import-worker/blender/adapter.py

Blender opens nothing from the command line. `adapter.py` checks the input in the contract's order
(§4: contract major, manifest hash, exactly the manifest's files, each size and SHA-256, the source
budgets), opens the primary file with scripts disabled (`-Y` and `use_scripts=False`), and exports
one GLB (`output/model.glb`) with modifiers applied, Y up, no Draco, no cameras or lights.

- **Units**: the exporter does not apply `scale_length`, so a root empty scaled by it does (rigs
  included). `units.source` gives the file's system and metres per unit (or the person's
  `sourceUnits`), and every correction is a normalization.
- **Dependencies**: libraries and file images, resolved as Blender resolves them, against the
  manifest only: `present`, `missing` or `outside-manifest`. Any but `present` makes the result
  `review_required` and not eligible for publication.
- **Coverage**: one entry per object type: in the output, expected non-visual (empties,
  lattices) or reported dropped (cameras, lights, hair, point clouds, volumes, Grease Pencil).
- **Warnings**: hidden objects included (or left out, with `hiddenObjects: exclude`), modifiers
  applied, shape keys dropped where modifiers apply, Geometry Nodes instances, constraints, and
  scripts the file holds that were not run. A `review` warning makes the result `review_required`.
- **Budgets**: the GLB is measured with the admission check's own formulas (`blender-adapter.test.ts`
  holds them equal to `inspectEmbeddedGlb`) against the profile's master budget; over any ceiling,
  the file is deleted and the attempt fails `resource_budget_exceeded`. The contract's schema takes
  positive figures only, so a dimension the file lacks is written as 1 and a warning names it.
- **Result**: written last, atomically. An expected failure is a failed result and exit 0; anything
  else is exit 1, recorded as `converter_crashed` with the logs.
- `profiles.json` is `resolveProfile` for the named profiles, generated from core and held equal by a
  test. No delivery tier, reduction or fidelity check is produced yet.

## acadrust adapter (`slot/acadrust/`)

The route for `.dwg` and `.dxf` under `auto` (or `route: 'acadrust'`), started with a fixed argument
vector:

    /usr/local/bin/node /opt/import-worker/acadrust/adapter.mjs

`adapter.ts` imports only Node built-ins, so the image bundles it with `main.ts`. It checks the input
in the contract's order (§4), detects the format from the file's first bytes, refuses options the
route does not offer (`hierarchy: 'flat'`, `hiddenObjects`), and runs the `acadrust-import` CLI
(`tools/import-worker/acadrust`) once: the input and output paths, the format, the profile's master
tessellation as a chord tolerance, the person's `sourceUnits` if stated, and every master ceiling.

- **CLI**: acadrust 0.6.9 at the revision the converter research measured. It reads the drawing
  strictly (a DXF that ends before its EOF marker is refused), writes one node per top-level
  model-space entity with faces (`export_document_parts` and `assemble_glb`; hierarchy
  `top-level-entities`, so blocks nested in an insert arrive as one node), measures the GLB with the
  admission check's formulas and writes it only when every ceiling holds. Over one, it writes nothing
  and the attempt fails `resource_budget_exceeded` naming each dimension; it never coarsens.
- **Units**: `$INSUNITS`, or the person's `sourceUnits`. A drawing without units is read as
  millimetres with a `review` warning. The unit scale, the Z-up to Y-up rotation and a non-zero
  `$INSBASE` are listed as normalizations.
- **Coverage**: every model-space entity, by acadrust's own kind: in the output; reported dropped
  (skipped, or its fills dropped and counted); expected non-visual (lines, text, dimensions, flat
  fills, inserts of blocks without surfaces); or unaccounted (a surface kind that wrote nothing and
  was not reported, a kind acadrust does not decode, an external reference). Paper space is listed,
  not converted.
- **Dependencies**: each external reference is a `dwg-xref`, `present` when the manifest holds a file
  of its name and `missing` otherwise. acadrust loads neither, so its insert is unaccounted and the
  result is not eligible for publication.
- **Failures**: neither DWG nor DXF, or a version acadrust does not read, is `unsupported_format`; a
  drawing it cannot parse, or a panic, is `converter_crashed` with acadrust's message; no 3D faces is
  `converter_output_invalid`; an OOM kill or the CPU limit is `resource_limit_exceeded`.
- Not produced yet: delivery files (an `info` warning names the tier the profile asked for),
  reductions and fidelity checks.

## Reconstruction adapter (`slot/reconstruction/`)

The route `open3d-tsdf`, for a capture bundle (`.scanbundle`, packed on the server from a stored
capture by core's `packCaptureBundle`; docs/spatial-studio/RECONSTRUCTION.md) under `auto`, started
with a fixed argument vector:

    /usr/bin/python3 -I -B /opt/import-worker/reconstruction/adapter.py

Debian's Python 3.13, with four wheels the image installs by hash
(`tools/import-worker/reconstruction/requirements.txt`: numpy, Open3D for CPUs, xatlas,
fast-simplification); the route's environment names their folder and sets `OMP_NUM_THREADS=2`.

- **Input** (`adapter.py`, standard library only): the contract's checks in order (§4), then the
  bundle: every entry stored and named `bundle.json`, `manifest.json` or `artifacts/<sha256>`, each
  artifact checked against its name, the capture manifest against the hash `bundle.json` records.
  Anything else is `unsupported_format` with the reason. Each keyframe the bundle names is checked as
  the capture contract defines it (tracked, rigid pose, intrinsics, image type and size, depth and
  confidence sizes) and refused with a reason, counted in the report's coverage. Keyframes from more
  than one tracking segment: only the segment with the most is fused, with a warning.
- **Fusion** (`fusion.py`, #55's measured default): Open3D TSDF of the depth with the phone's own
  poses (2 cm voxels, depth to 5 m, confidence at least 128, depth-jump pixels dropped), times the
  bundle's depth range factor when it has one; fragments under 50 triangles dropped; simplified to
  20,000 triangles when the profile allows reductions (reported as `mesh-simplify`), never otherwise;
  an xatlas atlas baked at 1024 px from the keyframe photos.
- **Output**: one master GLB in the capture's world frame (metres, Y up, not re-centred, so the scan
  node's transform places it), one node per provenance class (`measured` from raw depth, `inferred`
  from smoothed depth, `unknown` when the capture does not say), measured with the shared helpers
  against the master budget. Every result carries a `review` warning that it is an estimate, so it is
  `review_required`.
- **Helpers**: `slot/python/import_contract.py` (the request and input checks, the GLB figures,
  profiles and the result) is shared with the Blender adapter, which used to hold its own copy.

Tests: `slot-runner.test.ts` runs the real entrypoint as a host process with a fake converter
(`slot/test-support/`); `blender-adapter.test.ts` holds the shared Python helpers to core (needs
`python3`); `reconstruction-adapter.test.ts` runs the reconstruction adapter's bundle and keyframe
checks, and a refused bundle through the adapter as a process, with any `python3`;
`acadrust-adapter.test.ts` holds the acadrust adapter's numbers to core, checks its input
checks and its mapping of every CLI outcome with a stand-in CLI, and admits the real CLI's output for
the committed fixture (`tools/import-worker/acadrust/fixtures/`) with core's check;
`slot-image.test.ts` runs the real slot runner in an editor stand-in container against the image,
with the Compose service's options, and converts synthetic .blend files the image's own Blender
makes, the acadrust fixtures and a synthetic room capture (`slot/test-support/synthetic-capture.ts`),
when `IMPORT_WORKER_IMAGE` names an image. The isolation probes,
P11 included, are in `tools/import-isolation-gate` (`--import-worker-image`).

## Known limits

- The global slot (`maxRunning`) counts live leases. An attempt that was cancelled, or whose lease
  expired, is not counted while its converter is still being stopped. With one process running the
  loop, as intended, a cancel is handled by that loop before it claims again; but after a worker
  crash, a second worker could start while the dead worker's converter runs on. Counting
  unconfirmed attempts instead would block the queue for the whole grace period after every
  restart, so the real runner must stop a dead worker's converter (uid sweep or slot restart)
  before the slot is reused.
- The supervisor itself enforces wall time and output and log bytes only. Memory, CPU, PIDs, open
  files and bounded scratch can only be enforced by the sandbox.
- One slot runner drives one slot, and one process may drive a slot: a second process on the same
  slot would wipe it under the first. The editor runs one loop, which fits; more slots need a pool.
- A worker restarted many times in quick succession waits longer for each restart (Docker doubles
  the delay for a container that exits within 10 s of starting, up to a minute). The runner waits
  45 s for a ready worker; the supervisor's preflight timeout must be longer than that.
