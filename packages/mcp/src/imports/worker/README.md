# Import worker: supervisor and runners (phase 3)

**Conversion is disabled.** The only runner in this build, `REFUSING_RUNNER`, fails every attempt
with `isolation_unavailable` (converter contract §9). No converter runs until the real worker image
passes the complete isolation gate, P11 included, on the deployment runtime, and a reviewed runner is
added in its own pull request.

## The setting

`PASCAL_IMPORT_CONVERSION` is off when unset. **Do not set it.** `conversionSetting()` itself
refuses `enabled` (and anything but unset or `disabled`) with an error at start-up, because there is
no runner to enable; the switch exists so that the real runner, once it exists, sits behind an
explicit setting that is off by default.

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
