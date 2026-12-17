# Import pipeline: shared contract and ownership (phases 2 and 3)

Status: 2026-12-17. Phases 2 (streaming upload) and 3 (queue and managed storage) are built in
parallel, by separate sessions, against one shared contract:
[`packages/mcp/src/imports/contract.ts`](../../packages/mcp/src/imports/contract.ts). The
lifecycle and gates are in [ASSET-IMPORT-LIFECYCLE.md](ASSET-IMPORT-LIFECYCLE.md) and
[ASSET-IMPORT-REVIEW.md](ASSET-IMPORT-REVIEW.md). The converter contract is
[MODEL-IMPORT-CONVERTER-CONTRACT.md](MODEL-IMPORT-CONVERTER-CONTRACT.md), and its manifest schema is
`@pascal-app/core/import-contract`.

## The contract

- **Where it lives.** SQLite tables in the existing database, created by `migrateImportTables`: `import_jobs`, `import_files`, `import_upload_sessions`, `import_attempts` and `import_meta`. The migration is additive and idempotent, and never touches the scene tables (E-003).
- **Job states.** `uploading → validating → queued → running → review_ready → publishing → published`, with `failed`, `cancelled` and `expired`. The allowed moves are `JOB_TRANSITIONS`.
  - Every state change goes through `transitionJob`, a guarded update that succeeds for exactly one writer. A move may also set listed fields (`JobFieldUpdate`: expiry, lease, error, attempt count, published item, manifest hash) and nothing else. Leaving `running` clears the lease.
  - `JOB_STATE_OWNER` says which phase moves a job forward out of each state. The queue's reconciler may also expire `uploading` or `validating`, but only once `expires_at` has passed. The upload sets `expires_at` on entering `validating`.
  - `expires_at` means different things by state:
    - while `uploading` or `validating`: when the upload counts as abandoned;
    - while `failed` or `review_ready`: when retention reclaims the job;
    - in any other state: nothing. Entering those states clears it.
  - Open the database with `openImportDatabase`, which turns foreign keys on (SQLite needs that per connection), sets WAL and a busy timeout, and migrates.
  - Unique paths: a source or dependency path is unique per job, and an output, report or log path per attempt, so a retry can write its own `model.glb`.
- **Managed storage.** It sits beside the database (`<db>.imports/<job>/…`), like `.artifacts` and `.items`.
  - Names on disk are server ids (`IMPORT_ID`). A manifest path is metadata only and never touches disk, with one exception: an attempt's `input/`, where the supervisor places the sources at their manifest paths (converter contract §3), after the attempt's preflight passes. Build those paths only with `attemptInputPath`, which applies core's manifest path rules.
  - The helpers (`stagingPath`, `sourcePath`, `attemptDir`) refuse anything else.
  - Insert the job row before creating its directory, because the reconciler removes directories that have no job.
- **Roles.** The manifest's `primary` entry is stored as `import_files.role = 'source'`, exactly one per job, and `dependency` stays `dependency`. Only named profiles (`ProfileIdSchema`) are stored for now. A custom profile needs a contract decision first.
- **Limits.** `IMPORT_LIMITS` keeps today's production limit: 16 MiB per file and per job. Upload tokens last 15 minutes.
  - Raising a limit needs the integrated benchmark (roadmap step 7).
  - The converter contract's larger source ceilings are not enabled.

## Ownership

Each owner edits only its own paths. A change to `contract.ts`, `imports/index.ts` or this document goes through the integrator.

| Owner | Paths | Moves a job out of |
| --- | --- | --- |
| Integrator (main session) | `packages/mcp/src/imports/contract.ts`, `index.ts`, this document, ROADMAP and STATUS, merging, later the MCP tools and editor UI (phase 6) | none |
| Phase 2, streaming upload | `packages/mcp/src/imports/upload/**`; `apps/editor/app/api/imports/**`; `apps/editor/proxy.ts` (gate and matcher only); the upload section of DEPLOYMENT.md (proposed Nginx location, not applied) | `uploading`, `validating` |
| Phase 3, queue and managed storage | `packages/mcp/src/imports/queue/**`; `packages/mcp/src/imports/worker/**` | every state from `queued` on |

**Revised 2026-12-17, before either phase merged.**
- At the phases' request, three direct moves were added:
  - `queued → failed` and `review_ready → failed`, so the reconciler can fail a job whose source went missing without running it;
  - `validating → expired`, so an upload that dies while validating can expire.
- After the independent review:
  - Output paths became unique per attempt rather than per job, which would have blocked every retry.
  - `transitionJob` gained listed field updates and lease clearing.
  - `expires_at` got a defined meaning.
  - The shared opener and the `input/` path helper were added.

**Handoff.** The upload moves a job to `queued` only when:
- every declared file is `present`, with its length and SHA-256 verified;
- the `SourceManifest` (core) is built and its hash recorded in `import_jobs.manifest_sha256`.

The queue takes jobs from `queued`. Expiry and cleanup of abandoned uploads (`uploading` past `expires_at`) belong to the queue's reconciler, which moves them to `expired` and removes their staging files.

## Rules for both phases

- **Reuse what exists.** Use the editor's sign-in session or the scene API token (`guardSceneApiRequest`), the existing SQLite database and driver, and the data volume. No new service, database, dependency or queue system.
- **Capability tokens.** Upload tokens are opaque random values. Only their SHA-256 is stored, and they are never logged or put in a URL query.
  - Each token is bound to one job, one file, the `put` action, a size and an expiry.
  - A token cannot read, delete, publish or convert anything.
- **Conversion stays disabled.** No converter runs in phase 3. The worker module only defines the supervisor interface and a runner that refuses with `isolation_unavailable` unless the real worker passes the isolation gate with P11 (contract §9). That gate run is a later, separate step.
- **Tests.** Every behaviour needs a test, including the abuse cases the review lists:
  - **Phase 2 (streaming gate):** slow client, disconnect, missing `Content-Length`, simultaneous uploads, ENOSPC, an invalid or expired token, and a body over the limit.
  - **Phase 3 (queue and files gate):** transactional claim and lease, cancellation, restart recovery, crash injection at every transition, and multi-process races.
- **Deployment.** Nothing on the VM changes without the owner's OK. That includes the Nginx location for streaming, which is proposed in DEPLOYMENT.md, not applied.
