# Import worker: supervisor and runners (phase 3)

**Conversion is disabled.** The only runner in this build, `REFUSING_RUNNER`, fails every attempt
with `isolation_unavailable` (converter contract §9). No converter runs until the real worker image
passes the complete isolation gate, P11 included, on the deployment runtime, and a reviewed runner is
added in its own pull request.

## The setting

`PASCAL_IMPORT_CONVERSION` is off when unset. **Do not set it.** `selectRunner('enabled')` throws at
start-up, because there is no runner to enable; the switch exists so that the real runner, once it
exists, sits behind an explicit setting that is off by default.

## Supervisor (`supervisor.ts`)

`superviseAttempt(queue, lease, runner, signal, options)` runs one leased attempt to an outcome:

1. Rebuild the `SourceManifest` from the recorded source files (`source` is the primary entry) and
   check it against `import_jobs.manifest_sha256` (`manifest_mismatch`).
2. Build the `ConversionRequest` from `@pascal-app/core/import-contract` (`request_invalid`).
3. Create `attempts/<attempt>/{input,scratch,output,logs}` and write `request.json` read-only.
4. Mark the attempt running, then ask the runner's preflight. Not `ok` ends the attempt with
   `isolation_unavailable`. With the refusing runner this is where every attempt stops, before any
   user file is copied.
5. Stage the input: copy each source to `input/<manifest path>`, verifying every byte, then make
   `input/` read-only (files 0440, directories 0550). This is the one place a manifest path reaches
   the disk, because the converter contract requires it (§3); see the PR note to the integrator.
6. Start the converter, enforce `wallTimeMs` (`timeout`), stop it on cancel, a lost lease or a
   shutdown (`RunningConversion.kill`: SIGTERM, a grace period, SIGKILL, and wait until nothing of
   the tree is left).
7. Collect `result.json`: schema, echo of job, attempt and manifest, every output's size and hash
   against the disk (no links), totals within `outputBytes` and `logBytes`. A non-zero exit is
   `converter_crashed` whatever the result says; a zero exit with no result is
   `converter_output_invalid`.

Limits are the contract's process limits, at most its maxima. The supervisor enforces wall time,
output and log bytes itself; memory, CPU, PIDs, open files and bounded scratch belong to the runner's
sandbox (a tmpfs, the container's limits), which is the only place they can be enforced.

## Loop (`loop.ts`)

`ImportWorker` reconciles at start and every minute, and runs one attempt at a time: claim, renew
the lease every quarter of it, supervise, complete, tidy the job's directory. A cancel or a lost lease
stops the converter's process tree; the attempt is then recorded as ended. `stop()` stops the running
attempt and leaves the job to its lease, so the next reconcile requeues it. Wiring the loop into the
editor's or the MCP server's start-up is left to the integrator; one process should run it.

`process-group.ts` is the building block a real runner can use to stop a tree. A descendant that
calls `setsid` escapes a process group (gate probe P9), so a real runner must also sweep by the
attempt's uid or restart its slot container.
