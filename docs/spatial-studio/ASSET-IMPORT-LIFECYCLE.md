# In-app asset import lifecycle — research proposal

Status: design discussion and agent verification plan, not implementation or measured performance. Owner direction: single-login self-hosted Spatial Studio; reuse existing app, auth, MCP, SQLite where useful, persistent filesystem and workspace library. No new external database, broker, upload daemon or separate product. Deep Research was rate-limited; this document captures prior discussion and limited source inspection, not a completed independent research report.

**Independent review:** See [ASSET-IMPORT-REVIEW.md](ASSET-IMPORT-REVIEW.md) for verified source audit, experiments, corrected decisions and blockers. That review supersedes illustrative claims below where they differ.

## Evidence and boundaries

Base inspected: c494f832fa3d873bf5d519af7cd95818790a2dfe. [OBJECTS.md](OBJECTS.md) documents existing GLB/STL library, 16 MiB per file and converted GLB, shared database path plus .items listings and .artifacts immutable bytes, unlisting distinct from reclamation. Existing structural validation, bounds verification, aggregate quota and route tests have gaps. apps/editor/app/api/artifacts/[sha256]/route.ts uses DiskArtifactStore(resolveDefaultDatabasePath()), existing scene API guard, readBodyWithin (whole body buffered), and separate splat limit/concurrency guard. Do not generalize the splat exception or weaken scan/scene access. Audit actual SQLite schema, driver, migrations, process topology, storage and auth before selecting integration points. No schema audit or runtime benchmark was completed for this proposal.

Related [PR #33](https://github.com/faiz-muttaqin/spatial-studio/pull/33): its research phase is closed. Converter selection is final in the [converter decision](https://github.com/faiz-muttaqin/spatial-studio/blob/aa418de63fb120b43c871ac950a6d4d0d57bfe89/docs/spatial-studio/MODEL-IMPORT-CONVERTER-DECISION.md) (Blender CLI for `.blend`, acadrust for DWG/DXF including 3D surfaces and meshes, OCCT for STEP; OpenCADStudio is an optional explicit alternate for DWG solids only, never an automatic fallback), and the single versioned [converter contract v1.0](https://github.com/faiz-muttaqin/spatial-studio/blob/aa418de63fb120b43c871ac950a6d4d0d57bfe89/docs/spatial-studio/MODEL-IMPORT-CONVERTER-CONTRACT.md) defines the adapter boundary, hard source/master/decoded-resource budgets, the converter report and the mandatory isolation gate. This proposal owns everything outside that boundary: authentication, upload sessions, staging, the queue, retention, publication and cleanup. The [first implementation scope](https://github.com/faiz-muttaqin/spatial-studio/blob/aa418de63fb120b43c871ac950a6d4d0d57bfe89/docs/spatial-studio/MODEL-IMPORT-FIRST-IMPLEMENTATION.md) sets the agreed first implementation scopes. Do not depend on unmerged PR code; the contract is the only coupling.

## Proposed architecture

One modular monolith in apps/editor and existing MCP package; shared internal service for browser, Android and agent. Reuse existing package boundaries and storage adapters, no duplicate permanent asset library. MCP control plane handles capability discovery, authorization, job and file metadata; HTTPS data plane transfers binary directly without base64 or LLM context. Use runtime libraries first. Conversion orchestration is in-app; heavy/untrusted converters execute in isolated subprocesses with enforceable resource and access limits. A subprocess alone is not a sandbox. A supervised worker entrypoint within the same deployment/revision is acceptable if Next request lifecycle cannot guarantee durable execution; no independent service by default. Do not run background work solely in an unawaited request promise.

Flow: create session → stream to staging → verify length/hash/format → durable enqueue automatically → isolated conversion → validate output and review → explicit publish into existing library → cleanup. Manual inspect-first and batch comparison modes optional. One worker initially. No automatic publication of partial or unsupported geometry. Preserve source until successful publish/review, not merely converter exit. Existing GLB/STL direct path stays working.

## Upload and authorization

Initial implementation: native streaming PUT of one whole file per capability. Embedded @tus/server + @tus/file-store is deferred until two conditions hold: it is shown to work on the production build (Node 22.23.4, the Next production build, Nginx/TLS, cookies and bearers, Android) and a resumability requirement is demonstrated on real connections; no tusd deployment unless separately justified. Browser uses existing auth and CSRF/origin policy; MCP uses existing authenticated principal and authorization. Short-lived opaque random token (hash stored, never log plaintext), bound to session, action, project/workspace, size and expiry; initial 15 min proposal, refresh only after reauthorization. Upload token cannot read, delete, publish or convert arbitrary files. Validate each request including resume HEAD/PATCH; scope download tokens separately to file ID and read method. Use TLS, redaction, no token in query where avoidable. Verify content independently of filename/MIME; enforce streaming byte count even without Content-Length, quota reservation, abort cleanup, checksum and idempotent completion. Do not allow caller paths, arbitrary converter arguments or URLs. Return bounded metadata, not binary.

Proposed MCP tools (names subject to existing conventions): get_upload_capabilities, create_upload_session, get_upload_status, refresh_upload_token, complete_upload, cancel_upload, list_imports, inspect_import, list_import_files, inspect_import_file, get_download_url, read_conversion_report, start/retry/cancel_conversion, compare_conversion_outputs, publish_asset, set_retention_policy, delete_import_file, delete_import, get_storage_usage, cleanup_imports. Prefer small initial tool set and existing annotation/security policy. Explicit destructive operations, dry-run cleanup and reference checks. No arbitrary filesystem access. Browser Import Manager shares service and shows status, file tree, previews, warnings, storage, retry/publish/delete; unknown progress stays indeterminate.

## Storage and durable state

Reuse existing SQLite driver/database/migrations if audit confirms suitable server-side access. No new DB service. Binary bytes stay on filesystem, not SQLite BLOB. Suggested minimal tables: upload_sessions (token hash, expiry, size, state, reserved quota), import_jobs (state, attempt, lease, options, retention, provenance, published asset ID), import_files (opaque ID, role, relative path, bytes, hash, presence). Avoid duplicate authority: SQLite owns lifecycle/index; filesystem owns bytes; optional portable manifest is derived export. If existing architecture makes SQLite unsuitable, document evidence and compare atomic JSON manifests; do not create a second DB silently.

Illustrative managed root adjacent to existing storage, outside Git and web public root:

    <persistent-root>/imports/
      <job-id>/
        source/           # immutable input, server-generated filename
        staging/          # partial upload
        attempts/<id>/
          extracted/      # textures/materials/geometry, only as needed
          output/         # master GLB and optional variants
          previews/
          reports/
          logs/

Permanent publish uses existing .items/.artifacts contract and reference semantics; no parallel assets directory. Audit backup/restore and volume ownership. File IDs map to server-controlled paths; reject traversal, symlinks/hardlink escapes, archive expansion and unsafe external references. Converter receives only job-specific read-only inputs and bounded writable scratch, no credentials, network, project mounts or Docker socket. Review embedded scripts (Blender -Y), third-party build scripts and licenses. Cap CPU, memory, pids, time, output, extraction and logs. Never expose raw HTML/SVG/logs as trusted content.

State machine: uploading → validating → queued → running → review_ready → publishing → published; failed/cancelled/expired branches, retry creates attempt, deletion is explicit state. Short SQLite transactions, atomic claim/lease, heartbeat, bounded retries, idempotent finalization/publish, cancellation terminates process tree. No transaction held during conversion. On restart reconcile expired leases, incomplete files, orphan files, missing outputs, pending publish and quota reservations. Filesystem and SQLite are not one atomic transaction: stage/verify/rename on same volume, record durable intent, reconcile each crash boundary. Verify fsync/durability needs. Periodic reconciliation even if filesystem watcher used. Protect active jobs from cleanup. Test deploy restart and migration rollback/backup compatibility.

## Retention and budgets

Default ephemeral: after successful verified publish delete source and intermediate outputs, retain published asset and compact provenance/report; warn that re-conversion needs re-upload. retain-source and retain-all explicit opt-in/pin. Suggested idle incomplete upload 24h, failed/review-ready 24h (configurable), active jobs protected, token 15min independent of file retention. Expired review jobs should be visible before cleanup where practical. Delete temporary files manually via scoped IDs only when no active dependency. Unlisting published assets is not deletion; do not reclaim referenced immutable artifacts (including scene history/shared scenes) until reference audit proves safe. Avoid indefinite trash duplication; bounded grace period optional. Report deleted bytes and failures.

16 MiB remains production policy until measured review. Test 16/32/64/128/256 MiB master/output tiers and optional 256/512 MiB source ceilings in disposable harness. Separate source, master, desktop/mobile delivery, collider and aggregate quota. Reserve free disk headroom including concurrent source, extraction, output, publish copies and logs. Enforce per-job scratch quota and global limits; stop safely on disk pressure. 4096² RGBA8 texture decodes to 64 MiB before mipmaps; file size alone does not predict GPU/RAM. Master and optimized variants separate; preserve hierarchy/pivots/materials, validate decoder support. Track source/output hashes, app Git SHA, converter version/image digest, options, timestamps, warnings, unit normalization and deletion status. Git tracks code/config/migrations, never user files/tokens/runtime DB.

## Research leads (verify current docs, licenses and compatibility)

- Native Web/Node streams, node:fs/promises, node:crypto, node:child_process, existing Zod and SQLite: prefer built-ins and current dependencies.
- https://tus.io/protocols/resumable-upload — protocol; https://github.com/tus/tus-node-server — embedded server/file store; https://github.com/tus/tus-js-client — client; https://github.com/transloadit/uppy — optional UI. tusd is comparison only, not preferred deployment.
- https://github.com/npm/write-file-atomic — optional atomic writes; https://github.com/sindresorhus/p-queue — in-process concurrency only, not durable queue; https://github.com/paulmillr/chokidar — optional wake-up, not correctness mechanism.
- https://www.sqlite.org/lang_transaction.html and https://www.sqlite.org/wal.html — transaction/concurrency tradeoffs; verify existing settings, no blanket WAL change.
- https://github.com/KhronosGroup/glTF-Validator — output validation; actual Three.js loader and independent bounds/fidelity checks required.
- https://modelcontextprotocol.io/specification/ — verify current transport/auth conventions; upload capability is application-specific, not a standard MCP binary upload feature.

These are research leads, not newly verified compatibility or benchmark results. Pin versions, review licenses/transitive dependencies and build scripts; treat external content as untrusted data.

## Agent verification and benchmark plan

Read root AGENTS.md, apps/editor/AGENTS.md, DECISIONS.md, relevant architecture docs, OBJECTS.md, ROADMAP.md, STATUS.md and PR #33. Audit actual file:line paths for auth, database, storage, migrations, MCP annotations, upload limits, proxy, worker lifecycle, reference checks and deployment. Record discrepancies and propose smallest viable integration. Do not modify production or merge this research PR without review.

1. Compare native PUT vs embedded tus with same fixtures and resource limits; measure throughput, peak RSS/cgroup memory, disk amplification, CPU, resume bytes, time-to-ready, concurrent uploads and interruption recovery. Test real Android if available, report emulator separately.
2. Test boundary sizes below/exact/above limits, chunked body, wrong hash/length, malformed formats, expiry/revocation, cross-session token, replay, CSRF, traversal/symlink, malicious archive/external assets, quota exhaustion and disconnect.
3. Prototype durable queue and filesystem reconciliation in disposable data directory; kill/restart at every state boundary, duplicate completion, simultaneous claims, cancellation, timeout, OOM, failed publish, cleanup races and orphan recovery. Verify no loss of published references and no token leakage.
4. Reuse converter fixtures from PR #33, separate parse/convert/validation times. Compare output fidelity and completeness before performance. Test extraction listing, bounded reports, download, preview, publish, deletion and retention through both MCP and browser; verify existing scene/library/capture behavior unchanged.
5. Record host/runtime/versions, fixture hashes/licenses, commands, cold/warm runs, median/range, failures and untested cases. Use original VM 2 CPU/2 GiB baseline if available; stop under unsafe resource pressure. No private data in Git.
6. Deliver evidence report with architecture decision, source audit, measured pros/cons, safe budgets, schema/migration proposal, threat model, phased implementation and explicit blockers. Prefer docs-only follow-up in this branch until design approved; experimental code only in isolated harness, separate implementation PR after approval.

Suggested phases: A audit and contract; B streaming PUT + scoped sessions; C durable queue and isolated converter adapter; D review/publish/cleanup; E MCP/UI management; F tus (only once the deferral conditions in "Upload and authorization" are met) and optimization based on measurements. No external service or database unless measured need and explicit approval. No production changes, purchases or deployment in this research PR.
