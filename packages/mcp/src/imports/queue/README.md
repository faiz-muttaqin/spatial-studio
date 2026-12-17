# Import queue and managed storage (phase 3)

The durable queue over the shared SQLite database, and the housekeeping of `<db>.imports/`. It is
built against the shared contract in [`../contract.ts`](../contract.ts); ownership and rules are in
[IMPORT-PIPELINE-CONTRACT.md](../../../../../docs/spatial-studio/IMPORT-PIPELINE-CONTRACT.md).

Jobs arrive in `queued` from the upload, with their source files `present` and `manifest_sha256`
set. From there the queue owns every state, plus the expiry of abandoned uploads.

## `ImportQueue` (`store.ts`)

The database is opened with the contract's `openImportDatabase`. Every write is one short
`BEGIN IMMEDIATE` transaction with a synchronous body, so nothing waits on a file, a process or the
network while one is open. Every state change goes through `transitionJob`, which clears the lease
on leaving `running` and `expires_at` where it means nothing.

- `claimNext(workerId, leaseMs, { reserveDisk })`: takes the job longest in `queued` that fits on
  the volume, moves it to `running`, creates attempt `attempt_count + 1` (`leased`) and leases it.
  - It answers `busy` while `maxRunning` (default 1) leases are live across every process.
  - With `reserveDisk` (the default), a job fits when the volume can hold its source, scratch,
    output and logs plus a 512 MiB reserve. When the oldest job does not fit, the next of the 50
    longest-waiting that does is taken; when none fits, it answers `disk_short` and all stay queued.
  - The worker passes `reserveDisk: false` for a runner that refuses every attempt before staging
    (the refusing runner), so a refusal never waits for space.
- `heartbeat(lease)`: extends the lease, only while the job is still `running` at the lease's
  `version`, under its owner, unexpired, with this attempt live. `leaseIsLive(lease)` asks the
  same question without extending it; the supervisor asks it again right before starting anything.
- `markRunning(lease)`: attempt `leased → running`, fenced the same way.
- `complete(lease, outcome)`: `running → review_ready` with the attempt's files recorded
  (`output`, `preview`, `report`, `log`, keyed `attempts/<attempt>/<path>`; the server's own
  `review.json` and `previews/` among them), or
  `running → failed` with a converter-contract failure code. Either sets `expires_at` to now plus
  the retention (`finishedRetentionMs`, 24 h). Fenced.
- `retry(jobId)`: `failed` or `review_ready` back to `queued`, while
  `attempt_count < maxAttempts` (default 3), and only for a job that passed the upload's handoff
  (`manifest_sha256` set) and has run at least once.
- `cancel(jobId)`: `queued`, `running` or `review_ready` to `cancelled`. A running attempt is
  marked `cancelled` in the same transaction; in-process listeners (`onCancel`) hear at once,
  another process at its next refused heartbeat.
- `confirmEnded(attemptId)`: records that a stopped attempt's process is gone, so its directory
  may be removed.
- `reconcile(now, options)`: recovery and retention, below.

A stale worker, one whose lease expired or whose job was re-claimed or cancelled, is refused by
`heartbeat`, `markRunning` and `complete` and changes nothing.

## `reconcile` (`housekeeping.ts`)

The worker runs a `full` reconcile at start-up and hourly, and a `recent` one every minute. A
`recent` run does every database pass but checks and sweeps only jobs that can still change
(`queued`, `running`, `failed`, `review_ready`) and terminal jobs that changed since shortly before
the previous run; it does not scan the root. A terminal job that is already tidied has nothing to
do, so the per-minute cost does not grow with retained jobs.

Every pass runs whatever the others did: one that throws (a full disk, a locked database) is
reported and the next still runs, so the sweep that frees space is never skipped. Within a pass
each row is handled on its own, so a corrupt row is reported and skipped. Passes yield to the event
loop between passes and every `batchSize` (100) rows. Each change is a short transaction that
re-reads what it guards, and only then is the disk touched, so a crash anywhere leaves work the next
run finishes. A second run straight after a first is quiet (`isQuiet`).

1. Expired leases: the attempt becomes `failed`, the job `running → queued`, or `→ failed` on the
   last allowed attempt.
2. Attempts left `leased`/`running` that are not their job's live attempt become `failed`.
3. Queued jobs that used every attempt, or waited longer than `maxQueuedMs` (24 h, so sources do
   not pile up when no worker runs), become `failed`.
4. Jobs in `publishing` longer than `publishingTimeoutMs` (30 min) go back to `review_ready`,
   where publishing again finishes them ([`../review`](../review/README.md)) onto the same item.
5. `uploading` and `validating` jobs whose `expires_at` has passed become `expired`; their open
   upload sessions `expired`, their staging rows `deleted`. The time is checked again inside the
   transaction, so an upload that has just extended it is not expired.
6. `failed` and `review_ready` jobs whose `expires_at` has passed (or, without one, `updated_at`
   plus the retention) become `expired`, checked again inside the transaction.
7. Retention, as rows: `published`, `cancelled` and `expired` jobs release their files (`ephemeral`:
   all; `retain-source`: all but the source; `retain-all`: none). The rows stay as the compact record.
8. Files recorded `present` that are missing, not a regular file, or the wrong size are marked
   `deleted`, and a `queued` or `review_ready` job that had them is failed with `manifest_mismatch`
   in the same transaction. A row whose ids are not server ids is corrupt: marked `deleted`, its job
   failed with `internal_error`.
9. The sweep: every job directory is brought to what its rows keep. Kept: files recorded `present`,
   and the whole directory of an attempt that may still run (live, or stopped less than 10 minutes
   ago without `confirmEnded`). Removed: staging leftovers, source files with no `present` row,
   unrecorded attempt files, attempts with nothing recorded, tombstones a crash left, anything
   planted. Directories are removed "if empty" with `rmdir` only, so one a claim has just filled
   stays. Job directories with no job row go after a 1 h grace. Names that are not server ids are
   reported and left alone. `uploading`, `validating` and `publishing` jobs are never touched.

## Deletion (`safe-fs.ts`)

Every removal starts from a path the contract helpers build, inside the imports root, below
components that are real directories. Files and links are unlinked (never followed). A directory is
first renamed into a fresh 0700 tombstone beside it (`.removing-<hex>`), then emptied one directory
at a time: each is opened with `O_NOFOLLOW | O_DIRECTORY`, its device and inode taken from that
descriptor, its mode changed only through it (`fchmod`), and the path checked to be that same
directory before every listing, unlink, rename and rmdir. Subdirectories are renamed out into the
tombstone before they are opened. A swap is reported and left for the next run. Reclaimed bytes
are allocated bytes (`blocks × 512`) of files whose last link went.

Node has no `unlinkat` or `renameat`, so a same-uid process could still swap a directory between a
check and the single syscall after it. In the deployment, converters run under another uid or in
another container and cannot enter a tombstone at all.

## Tests

`bun test src/imports/queue src/imports/worker` from `packages/mcp`. They use real SQLite files and
real files in temporary directories. The race, crash and concurrency tests run separate Bun
processes (`test-support/child.ts`) that wait at a file barrier. `test-support/` is used by no
production code and is excluded from the build.
