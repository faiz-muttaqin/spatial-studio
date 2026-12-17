# Import queue and managed storage (phase 3)

The durable queue over the shared SQLite database, and the housekeeping of `<db>.imports/`. It is
built against the shared contract in [`../contract.ts`](../contract.ts); ownership and rules are in
[IMPORT-PIPELINE-CONTRACT.md](../../../../../docs/spatial-studio/IMPORT-PIPELINE-CONTRACT.md).

Jobs arrive in `queued` from the upload, with their source files `present` and `manifest_sha256`
set. From there the queue owns every state, plus the expiry of abandoned uploads.

## `ImportQueue` (`store.ts`)

Every write is one short `BEGIN IMMEDIATE` transaction with a synchronous body, so nothing waits
on a file, a process or the network while one is open. Every state change goes through
`transitionJob`.

- `claimNext(workerId, leaseMs)`: takes the job longest in `queued`, moves it to `running`,
  creates attempt `attempt_count + 1` (`leased`) and leases it. It answers `busy` while
  `maxRunning` (default 1) leases are live across every process, and `disk_short` (the job stays
  queued) when the volume cannot hold the job's source, scratch, output and logs plus a 512 MiB
  reserve.
- `heartbeat(lease)`: extends the lease, only while the job is still `running` at the lease's
  `version`, under its owner, unexpired, with this attempt live.
- `markRunning(lease)`: attempt `leased → running`, fenced the same way.
- `complete(lease, outcome)`: `running → review_ready` with the attempt's files recorded
  (`output`, `preview`, `report`, `log`, keyed `attempts/<attempt>/<path>`), or
  `running → failed` with a converter-contract failure code. Fenced.
- `retry(jobId)`: `failed` or `review_ready` back to `queued`, while
  `attempt_count < maxAttempts` (default 3).
- `cancel(jobId)`: `queued`, `running` or `review_ready` to `cancelled`. A running attempt is
  marked `cancelled` in the same transaction; in-process listeners (`onCancel`) hear at once,
  another process at its next refused heartbeat.
- `confirmEnded(attemptId)`: records that a stopped attempt's process is gone, so its directory
  may be removed.
- `reconcile(now)`: recovery and retention, below.

A stale worker, one whose lease expired or whose job was re-claimed or cancelled, is refused by
`heartbeat`, `markRunning` and `complete` and changes nothing.

## `reconcile` (`housekeeping.ts`)

Run at start-up and periodically (the worker loop does both). Each pass reads, changes the database
in short guarded transactions, and only then touches the disk, so a crash anywhere leaves work the
next run finishes. A second run straight after a first is quiet (`isQuiet`).

1. Expired leases: the attempt becomes `failed`, the job `running → queued`, or `→ failed` on the
   last allowed attempt.
2. Attempts left `leased`/`running` that are not their job's live attempt become `failed`.
3. `uploading` jobs past `expires_at` become `expired`; their upload sessions `expired`, their
   staging rows `deleted`.
4. `failed` and `review_ready` jobs older than 24 h (configurable) become `expired`.
5. Retention, as rows: `published`, `cancelled` and `expired` jobs release their files (`ephemeral`:
   all; `retain-source`: all but the source; `retain-all`: none). The rows stay as the compact record.
6. Files recorded `present` that are missing, not a regular file, or the wrong size are marked
   `deleted`; a `queued` or `review_ready` job that had them is failed with `manifest_mismatch` in
   the same transaction (through the allowed moves; no attempt is recorded because none ran).
7. The sweep: every job directory is brought to what its rows keep. Kept: files recorded `present`,
   and the whole directory of an attempt that may still run (live, or stopped less than 10 minutes
   ago without `confirmEnded`). Removed: staging leftovers, unrecorded attempt files, attempts with
   nothing recorded, anything planted. Job directories with no job row go after a 1 h grace. Names
   that are not server ids are reported and left alone. `uploading`, `validating` and `publishing`
   jobs are never touched.

Deletion (`safe-fs.ts`) starts only from paths the contract helpers build, stays inside the imports
root, removes links as links at every depth, stops at an intermediate component that is not a real
directory, and checks a directory's real path before listing it. Node has no `unlinkat`, so a window
remains between that check and the listing; it is closed by never sweeping an attempt that may still
have a live writer.

## Tests

`bun test src/imports/queue src/imports/worker` from `packages/mcp`. They use real SQLite files and
real files in temporary directories; the race and crash tests run separate Bun processes
(`test-support/child.ts`). Nothing in `test-support/` is used by production code.
