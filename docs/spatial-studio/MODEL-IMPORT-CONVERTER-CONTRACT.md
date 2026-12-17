# Model import converter contract (v1.0)

Status: contract v1.0 proposed 2026-12-17. **Research only: no implementation exists**, and nothing
here is a safety guarantee. This is the one normative description of what a converter adapter
receives and returns. [MODEL-IMPORT-CONVERTER-DECISION.md](MODEL-IMPORT-CONVERTER-DECISION.md) says
which converters sit behind it and why;
[ASSET-IMPORT-LIFECYCLE.md / ASSET-IMPORT-REVIEW.md](https://github.com/faiz-muttaqin/spatial-studio/pull/34)
(PR #34) says what wraps it. Evidence for every number below is in
[MODEL-IMPORT-BENCHMARK-FOLLOWUP.md](MODEL-IMPORT-BENCHMARK-FOLLOWUP.md); each budget is labelled
with its basis, and where the basis is "provisional" it was not measured.

## 1. Ownership

The boundary is the one PR #34's independent review already states: PR #33 owns converter
candidates, native-versus-export fidelity, converter timings and this adapter contract; PR #34
owns upload, capabilities, staging, the queue, recovery, retention and publication into the
existing library.

| This contract owns | PR #34 owns, and this contract never does |
| --- | --- |
| Format detection and input inspection | Authentication, upload sessions, capability tokens |
| Verifying the staged source against its manifest | Staging, quota reservation, archive extraction |
| Running one converter route, once, in an attempt directory | The job queue, leases, retries, restart reconciliation |
| Output budgets, validation, the structured report | **Retention, cleanup and publication policy**, including how long source and master survive |
| Isolation self-check inside the runtime it runs in | Choosing and deploying that runtime (§9) |
| Never publishing, deleting or moving anything outside its attempt directory | Calling the library's publish path, and deciding when an output is published |

Consequences stated once, here: source and master files are inputs to and outputs of attempts,
never policy. Whether they are kept through review, and deleted after a successful publication,
is PR #34's lifecycle (its default is: preserve both through review and explicit publication,
then clean up staging unless retention was requested). This contract only guarantees that it never
deletes or modifies the source and never writes outside its attempt directory, so that policy can
be applied safely from outside.

## 2. Versioning

`CONVERTER_CONTRACT_VERSION = '1.0'`, following the capture contract's convention (a major number
that breaks consumers, a minor number that only adds). Every request and every result carries it.
An adapter rejects a request whose major it does not implement (`contract_version_unsupported`);
a consumer accepts any result of its own major whose minor is at least the one it needs. Adding an
optional field or a failure code a consumer can treat as `internal_error` is a minor change;
changing a field's meaning, making one required, or changing a budget's semantics is a major one.
Profile parameter values (§5) are part of the contract: changing a number is a version bump, and a
report always echoes the resolved numbers so it stays self-describing.

## 3. Trust model and directory layout

The converter and everything it parses are untrusted. The adapter sees exactly two roots, both
supplied by the orchestrator and never derived from request content:

```
inputRoot/                 read-only. Exactly the files named in the manifest, nothing else.
attemptRoot/               writable, exclusive to ONE attempt, bounded, created empty.
  request.json             written by the orchestrator before start; read-only to the adapter
  scratch/                 temporary files, bounded (limits.scratchBytes)
  output/                  empty at start; final files only, bounded (limits.outputBytes)
  logs/                    bounded (limits.logBytes)
  progress.jsonl           optional, append-only, bounded
  result.json              written LAST, atomically (temporary name, then rename)
```

- A retry is a new attempt with a new `attemptRoot`. A finished attempt directory is never
  modified again, so a previous attempt's outputs and report stay inspectable.
- The converter's working directory, `HOME` and temporary directory are inside `scratch/`. Its
  environment is an allowlist (`PATH`, `HOME`, `TMPDIR`, `LANG`, and converter-specific settings
  the adapter itself sets). **No application environment variable is inherited.**
- The converter gets no network, no credentials, no database, no `.artifacts`/`.items` library, no
  Docker socket and no path outside the two roots. Scrubbing the environment alone is not
  isolation (§9).
- Communication is files plus the process's exit status. There is no socket and no shared
  database between the converter and the application, which is what lets §9's worker variant
  exist at all.
- Cancellation is the orchestrator terminating the converter's whole process tree (a bounded
  grace period, then `SIGKILL`) and recording the attempt `cancelled`. Adapters must not need
  cooperation to stop. A converter that double-forks out of its group is exactly what the §9 gate
  must prove cannot survive.

## 4. Source manifest (immutable)

```ts
export const CONVERTER_CONTRACT_VERSION = '1.0' as const
export type Sha256 = string // 64 lowercase hex characters

export interface ManifestEntry {
  /** Relative, forward-slash, NFC-normalised, no `..`, no absolute or drive prefix, no NUL,
   *  no symlink; unique even case-insensitively. Opaque to the application's own file IDs. */
  readonly path: string
  readonly role: 'primary' | 'dependency'
  readonly bytes: number
  readonly sha256: Sha256
}

export interface SourceManifest {
  readonly manifestVersion: 1
  /** Sorted by `path` in byte order. Exactly one entry has role 'primary'. */
  readonly entries: readonly ManifestEntry[]
  /** SHA-256 of the RFC 8785 (JSON Canonicalization Scheme) form of { manifestVersion, entries }.
   *  Computed by the orchestrator, recomputed by the adapter. */
  readonly manifestSha256: Sha256
}
```

Before any conversion work the adapter checks, in this order, and fails closed on the first
violation: the contract major; the manifest's own hash; that `inputRoot` contains **exactly** the
manifest's files (an extra file is as wrong as a missing one); every entry's size and SHA-256; the
source budgets in §5.1. A mismatch is `manifest_mismatch`, never a warning, and no output is
produced. Dependencies are declared by the staging layer (PR #34), not discovered and fetched by the
converter: a reference to anything not in the manifest is reported as missing, never resolved from
the filesystem or the network.

## 5. Profiles and hard budgets

A profile is a named, versioned bundle of numbers. **Every ceiling below is hard**: exceeding it is
a failure (`resource_budget_exceeded`), never a silent loosening of tessellation, a silent
decimation, or a truncated output. Where a request would exceed a budget, the caller must choose a
different profile or `custom` values explicitly and start a new attempt.

### 5.1 Source ceilings (checked on the manifest, before any parsing)

| Limit | Value | Basis |
| --- | --- | --- |
| Bytes per file | 64 MiB | The largest source converted in this research was a 54.8 MiB `.blend`; nothing larger was measured |
| Bytes per bundle | 128 MiB | Provisional (twice the per-file ceiling) |
| Files per bundle | 64 | Provisional |

Raising any of them needs a measurement at the new size, in the production resource envelope, first.

### 5.2 Output ceilings (checked on the produced files; the same names apply to every tier)

| Ceiling | Master | Desktop delivery | Mobile delivery |
| --- | ---: | ---: | ---: |
| Bytes | 64 MiB | 16 MiB | 8 MiB |
| Triangles | 2,750,000 | 300,000 | 100,000 |
| Nodes | 20,000 | 5,000 | 2,000 |
| Primitives (draw calls) | 5,000 | 1,000 | 200 |
| Materials | 256 | 64 | 32 |
| Pixels per image side | 4096 | 2048 | 1024 |
| Total image pixels | 50,331,648 | 16,777,216 | 4,194,304 |
| Decoded texture bytes (RGBA8 + full mip chain, `w·h·4·4/3` summed) | 256 MiB | 128 MiB | 32 MiB |
| Decoded geometry bytes (`vertices·32 + indices·4`, an upper bound from accessor counts) | 256 MiB | 64 MiB | 24 MiB |

| Basis | Rows |
| --- | --- |
| Measured | Master bytes (two concurrent 64 MiB uploads peaked at 811 MiB inside the 2 GiB production limit; 256 MiB OOM-killed it); master triangles (the triangle count of that measured 64 MiB tier); desktop bytes (today's cap); the 4096² image side and the 3 × 4096² pixel total (the 4K-texture fixture) |
| Extrapolated from one point | Nodes (a 200,000-node file cost 2.1 s to parse in headless Chromium for no geometry; 20,000 is a tenth of it) |
| Provisional, not measured | Every desktop/mobile triangle, node, primitive, material and decoded-byte figure, and **every mobile figure is unverified: no real-device test was run** |

Decoded sizes are estimates computed from the file's declared dimensions and counts, not from
what a GPU would actually allocate. A file's byte size says nothing about them: a 1 MB GLB with one
16,384² texture crashed headless Chromium at about 3 GB, and an 8 MB GLB with 200,000 trivial nodes
cost 2.1 s of parse time (FOLLOWUP.md §3.4). The Khronos validator and the application's own
structural validator enforce none of these ceilings.

### 5.3 Profiles

| Profile | Master | Delivery | Tessellation requested (master → delivery) | Compression | Reduction on delivery |
| --- | --- | --- | --- | --- | --- |
| `preserve-detail` | yes | none | 0.01 mm / 5° | none | n/a |
| `balanced` | yes | desktop | 0.01 mm / 5° → 0.1 mm / 20° | `quantize` | allowed and reported |
| `lightweight-mobile` | yes | mobile | 0.01 mm / 5° → 1 mm / 30° | `quantize` | allowed and reported |
| `custom` | caller states every value, including each ceiling in §5.2 (never above these maxima) | | | | |

- **Tessellation values are requests, not guarantees.** They are the three OCCT tiers this research
  measured, passed as the mesher's linear and angular deflection. Measured maximum surface deviation
  on the six analytic fixtures was 0.049–0.203 mm at the 0.1 mm / 20° request (the box was exact;
  sphere 0.203 mm, torus 0.098 mm, cylinder 0.049 mm), 0.005–0.013 mm at 0.01 mm / 5°, and
  0.47–0.91 mm at 1 mm / 30°. **The sphere's 0.203 mm is about twice the 0.1 mm request**, so a
  request is a mesher input, not an error bound. A converter with no
  angular control (acadrust: chord tolerance only) records `angularDeflectionDeg: null`.
- A tessellation request that cannot meet the ceilings (for example 0.01 mm on a very large
  model) **fails**; the adapter does not coarsen it. This is the one rule that most prevents silent
  simplification.
- The master is never reduced. A delivery file is produced from the source at its own tessellation
  when the source is a CAD format, and from the master by explicit, reported steps when the source is
  already a mesh (Blender).
- `compression`: `none` and `quantize` need no decoder and are accepted by the current storage
  validator. **`draco` is not offered in v1.** The production viewer can decode it, but its default
  decoder path is the gstatic.com CDN (it failed offline in the browser test), the upload preview has
  no decoder at all, and a 1.05M-triangle mesh took 464 ms to decode against 28 ms uncompressed. It
  becomes available when `capabilities.selfHostedViewerDecoders` is true. `meshopt` and `ktx2`
  stay `capability_unsupported` until the storage schema's two diagnosed gaps are closed (a single-
  buffer assumption and an image `mimeType` allow-list).
- Delivery files carry no animation or morph targets that the master lacks, and the pipeline never
  merges meshes: the one-command `gltf-transform optimize` preset is forbidden because it silently
  merged 400 objects into one node and removed 70 % of a dense mesh's triangles.

## 6. Request and result

All of these are plain JSON documents; the TypeScript below is a precise description, not a
requirement to run in-process.

```ts
export type ProfileId = 'preserve-detail' | 'balanced' | 'lightweight-mobile'
export type Route = 'auto' | 'acadrust' | 'opencadstudio-step-occt'

export interface OutputBudget {
  readonly maxBytes: number
  readonly maxTriangles: number
  readonly maxNodes: number
  readonly maxPrimitives: number
  readonly maxMaterials: number
  readonly maxImageSidePx: number
  readonly maxTotalImagePixels: number
  readonly maxDecodedTextureBytes: number
  readonly maxDecodedGeometryBytes: number
}

export interface CustomProfile {
  readonly id: 'custom'
  readonly tessellation: { readonly linearDeflectionMm: number; readonly angularDeflectionDeg: number }
  readonly master: OutputBudget
  readonly delivery?: { readonly tier: 'desktop' | 'mobile'; readonly budget: OutputBudget }
  readonly compression: 'none' | 'quantize'
  readonly reduction: 'forbidden' | 'allowed-and-reported'
  /** Lower bound 0.005 mm; the ceilings above still apply. */
}

export interface ProcessLimits {            // contract maxima in brackets; callers may only lower them
  readonly memoryBytes: number              // [2 GiB]
  readonly wallTimeMs: number               // [300_000]
  readonly cpuTimeMs: number                // [600_000]
  readonly maxProcesses: number             // [128]
  readonly scratchBytes: number             // [1 GiB]
  readonly outputBytes: number              // [80 MiB]  master + one delivery
  readonly logBytes: number                 // [1 MiB]
  readonly openFiles: number                // [1024]
}

export interface DeploymentCapabilities {
  readonly selfHostedViewerDecoders: boolean   // gates Draco (§5.3)
}

export interface ConversionRequest {
  readonly contractVersion: typeof CONVERTER_CONTRACT_VERSION
  readonly jobId: string                      // opaque, caller-generated, echoed in the report
  readonly attemptId: string                  // unique per attempt
  readonly manifest: SourceManifest
  /** 'auto' picks by detected format from a fixed table (§10). An explicit route is used as given.
   *  There is never an automatic retry on another route. */
  readonly route: Route
  readonly profile: ProfileId | CustomProfile
  readonly options?: {
    /** Only when stated by a person; never inferred. Recorded in the report as an override. */
    readonly sourceUnits?: 'mm' | 'cm' | 'm' | 'in' | 'ft'
    /** Blender only. Default 'include', which is what the exporter does and what was measured. */
    readonly hiddenObjects?: 'include' | 'exclude'
    /** DWG/DXF via acadrust only. Default per profile. */
    readonly hierarchy?: 'flat' | 'by-entity'
  }
  readonly limits: ProcessLimits
  readonly capabilities: DeploymentCapabilities
  /** The application's Git SHA, supplied by the caller for provenance (the existing
   *  PASCAL_RUNTIME_VERSION convention); the adapter does not read the environment. */
  readonly applicationGitSha: string
}

export interface AttemptRoots {
  readonly inputRoot: string     // read-only
  readonly attemptRoot: string   // exclusive, writable, bounded
}

export interface ConverterAdapter {
  /** Isolation self-check from inside the runtime that will run the converter. A job must not
   *  start unless this returns `ok: true` (§9). */
  preflight(roots: AttemptRoots): Promise<IsolationReport>
  /** Cheap: no conversion. Detects the format, checks the manifest, lists what the input
   *  references and which route would run. */
  inspect(request: ConversionRequest, roots: AttemptRoots): Promise<InputInspection>
  /** Runs one route once. Never throws for an expected failure; every expected failure is a
   *  `ConversionResult` with `status: 'failed'` and a `FailureCode`. */
  convert(request: ConversionRequest, roots: AttemptRoots, onProgress?: (e: ProgressEvent) => void): Promise<ConversionResult>
}

export interface InputInspection {
  readonly detectedFormat: 'blend' | 'dwg' | 'dxf' | 'step' | 'glb' | 'stl' | 'unknown'
  readonly supported: boolean
  readonly route: Exclude<Route, 'auto'> | 'blender' | 'occt' | null
  /** Per-format entity/object counts: DWG entity types, Blender objects/modifiers/libraries. */
  readonly inventory: Readonly<Record<string, number>>
  readonly dependencies: readonly DependencyStatus[]
  readonly estimatedBudgetRisk: readonly string[]   // dimensions likely to exceed a ceiling
}

export interface DependencyStatus {
  readonly kind: 'blender-library' | 'blender-image' | 'dwg-xref'
  readonly reference: string          // as written in the source
  readonly state: 'present' | 'missing' | 'outside-manifest'
}

export type ConversionStatus = 'succeeded' | 'review_required' | 'failed' | 'cancelled'

export interface ConversionResult {
  readonly contractVersion: typeof CONVERTER_CONTRACT_VERSION
  readonly status: ConversionStatus
  readonly failure?: { readonly code: FailureCode; readonly detail: string }  // bounded, plain text
  readonly outputs: readonly OutputFile[]            // empty unless succeeded or review_required
  readonly report: ConversionReport                  // always present, even on failure
}

export interface OutputFile {
  readonly role: 'master' | 'delivery-desktop' | 'delivery-mobile' | 'collider' | 'preview' | 'report'
  readonly path: string              // relative to attemptRoot/output
  readonly bytes: number
  readonly sha256: Sha256
  readonly mediaType: string
}
// 'collider' is reserved in v1 and never produced.

export interface ProgressEvent {
  readonly stage: 'verifying' | 'inspecting' | 'converting' | 'validating'
  /** Only when the converter genuinely reports it. Most are single-shot batch processes, so an
   *  absent fraction is normal and must be shown as indeterminate, never invented. */
  readonly fraction?: number
}
```

### 6.1 The report

```ts
export interface ConversionReport {
  readonly contractVersion: typeof CONVERTER_CONTRACT_VERSION
  readonly jobId: string
  readonly attemptId: string
  readonly converter: {
    readonly route: Exclude<Route, 'auto'> | 'blender' | 'occt'
    readonly tools: readonly { readonly name: string; readonly version: string; readonly sha256OrImageDigest: string }[]
  }
  readonly applicationGitSha: string
  readonly sourceManifestSha256: Sha256
  readonly outputSha256: Readonly<Record<string, Sha256>>   // by OutputFile.path, computed after the final write
  readonly resolvedProfile: unknown   // the exact numbers used (a named profile's values filled in)
  readonly appliedTessellation: { readonly linearDeflectionMm: number | null; readonly angularDeflectionDeg: number | null }

  readonly timing: { readonly startedAt: string; readonly finishedAt: string; readonly wallTimeMs: number }
  readonly resources: { readonly peakMemoryBytes: number; readonly cpuTimeMs: number }

  readonly units: {
    readonly source: { readonly system: string; readonly metresPerUnit: number | null; readonly evidence: 'file-header' | 'override' | 'assumed' }
    readonly normalizedTo: 'metres-y-up'
    /** Every correction applied, e.g. a unit scale, an axis rotation, an origin shift. None silent. */
    readonly normalizations: readonly { readonly kind: string; readonly value: string }[]
  }
  readonly hierarchy: 'none' | 'top-level-entities' | 'source-structure'

  /** What the converter could see in the source and what became of each kind of thing. */
  readonly coverage: readonly { readonly kind: string; readonly count: number
    readonly accounting: 'in-output' | 'reported-dropped' | 'expected-non-visual' | 'unaccounted' }[]
  readonly dependencies: readonly DependencyStatus[]
  /** Direct references only. A link chain that failed when it was first authored leaves no trace
   *  in the final file, so completeness of an external bundle cannot be proven from the file. */
  readonly dependencyDiscovery: 'direct-references-only'

  readonly budgets: { readonly limits: OutputBudget; readonly measured: OutputBudget; readonly exceeded: readonly string[] }
  readonly reductions: readonly { readonly kind: 'texture-resize' | 'mesh-simplify'; readonly ratio: number
    readonly measuredSampledDeviationMm: number | null }[]
  readonly warnings: readonly { readonly code: string; readonly message: string; readonly severity: 'info' | 'review' | 'block' }[]
  readonly fidelity: readonly FidelityCheck[]            // possibly empty; empty means "not checked"

  /** Never 'verified' by an adapter itself. See §7.3. */
  readonly repeatability: 'unverified'
  readonly safeToReview: boolean
  readonly eligibleForPublication: boolean
}

export type FidelityCheck =
  | { readonly method: 'delivery-vs-master-sampled'; readonly maxDeviationMm: number; readonly p99DeviationMm: number }
  | { readonly method: 'source-reimport'; readonly details: string }           // Blender
  | { readonly method: 'closed-form-reference'; readonly maxDeviationMm: number; readonly volumeErrorPct: number | null }  // tests only
```

- `safeToReview`: the output parsed, stayed within every ceiling and has no `block` warning, so a
  preview can be attempted under the preview's own limits.
- `eligibleForPublication`: `safeToReview`, and no coverage entry is `unaccounted`, no dependency is
  `missing` or `outside-manifest` (unless the request said that is acceptable), and each present
  fidelity check is inside its profile. **It is an eligibility flag, not an approval.** Publication
  is PR #34's explicit action; neither flag authorises it.
- A `closed-form-reference` check exists only where a ground truth exists, i.e. in this research's
  fixtures and in acceptance tests. **A user's file has no such reference**, so for user input the
  report discloses the *requested* tessellation and any deflection the mesher reports, and the only
  independent geometric check available at runtime is delivery against master.

## 7. Report semantics that are easy to get wrong

### 7.1 Coverage is not a list of entity names

Cross-checking source entity types against a converter's own drop and skip warnings found that
acadrust's taxonomy does not map one-to-one to DXF type names (its report listed 15 dropped
"Solid" fills on a drawing with one literal `SOLID` entity). The ledger is therefore built per
converter, from that converter's own categories, and entries that carry visual content but are in
none of "output", "reported dropped" or "expected non-visual" are `unaccounted`, which blocks
`eligibleForPublication`.

### 7.2 Hierarchy

`hierarchy` states what survived, so a consumer never assumes more:

- acadrust through `export_document`: `none` (one node, one mesh, one primitive per colour).
- acadrust through `export_document_by_entity` + `assemble_glb`: `top-level-entities`. It does **not**
  recurse into block definitions: a table block placed once in modelspace with four nested leg
  inserts arrives as one node.
- The STEP route and Blender: `source-structure`.

### 7.3 Determinism is unverified

Same inputs and the same pinned tools have **not** been shown to produce the same bytes. Across 109
repeated (case, output) pairs in this research, 104 were byte-identical and 5 were not: acadrust on
two multi-solid DWGs (3 of 3 and 5 of 5 runs each produced distinct hashes, with and without an
explicit tolerance) and Blender on the packed-texture fixture (4 distinct hashes in 5 runs). The
causes were not investigated (a parallel-iteration order in acadrust and image re-encoding in
Blender are hypotheses only, neither tested). Therefore:

1. The contract promises nothing about repeatability, and `report.repeatability` is always
   `'unverified'`.
2. Identity is the hash **recorded in the attempt's own report**. Idempotency, caching and
   deduplication keys must be built from recorded output hashes, never predicted from input hash plus
   options, and a retry must not be assumed to reproduce a previous attempt's output.
3. A route may be called repeatable only after a verification (the same request run at least
   five times, all outputs byte-identical, recorded with the tool versions) exists in the research
   record. None does today beyond the per-case counts above.

## 8. Failure codes

Stable strings; a consumer treats an unknown code as `internal_error`.

| Code | Meaning |
| --- | --- |
| `contract_version_unsupported` | Request major is not implemented |
| `request_invalid` | Malformed request, profile or limits above the contract maxima |
| `manifest_mismatch` | Manifest hash, a file's size or hash, or the set of files in `inputRoot` differs from the manifest |
| `source_budget_exceeded` | A §5.1 ceiling |
| `unsupported_format` | Detected format has no route (including CAD versions the route refuses) |
| `capability_unsupported` | A requested option the deployment or route does not offer (Draco without self-hosted decoders; meshopt; KTX2) |
| `isolation_unavailable` | `preflight` did not return `ok` |
| `converter_crashed` | Non-zero exit, signal, or the tool's own error; the tool's exact bounded message is kept |
| `converter_output_invalid` | The tool exited 0 but produced no file, an empty file, or a file that does not parse. **A zero exit code is never success** (OpenCADStudio exited 0 while failing to open `Surface.dwg`) |
| `resource_budget_exceeded` | A §5.2 ceiling; `detail` lists every exceeded dimension with measured and allowed values |
| `resource_limit_exceeded` | A §6 process limit (memory, processes, scratch, output, logs, CPU) |
| `timeout` | `wallTimeMs` elapsed |
| `cancelled` | The orchestrator terminated the attempt |
| `internal_error` | An adapter defect; never an expected outcome |

## 9. Isolation is a mandatory gate

**No untrusted file reaches a converter, and no conversion endpoint is exposed, until §9.2 passes on
the actual deployment runtime.** A subprocess is not a sandbox, and a nonroot, capability-dropped
container that mounts the application's data and inherits its environment is not one either.
Evidence so far: the independent review in PR #34 found `unshare --user --map-root-user --net
--mount true` fails with `Operation not permitted` in a container with comparable restrictions, so
namespace-based isolation inside the existing container is not available as things stand, and no
working no-network, restricted-filesystem sandbox has been demonstrated here.

### 9.1 Where the converter runs

1. **Variant A, same container:** acceptable only if every probe in §9.2 passes *in the deployed
   container* using a kernel-enforced mechanism that does not need privileges the container lacks.
   Candidates that were **not tested** here and need testing: Landlock (filesystem, and TCP from ABI
   4) plus a seccomp filter denying socket creation, with `no_new_privs` and cgroup limits.
2. **Variant B, restricted worker container, if A cannot be proved:** a separate service built from
   this repository and deployed with it (same revision, same Compose project). Required properties:
   no network (`network_mode: none`), read-only root filesystem, all capabilities dropped,
   `no-new-privileges`, non-root user, memory, CPU and PID limits, `/tmp` as bounded tmpfs, **no
   Docker socket and no application environment or secrets**, and exactly one writable bind mount:
   the managed imports root. It does not mount the database, `.artifacts` or `.items`.
3. **A limitation PR #34 must reconcile if B is chosen.** Without the Docker API the application
   cannot start a container per job, so mounts cannot be per job: the worker sees the whole imports
   root, which holds every job's staged files. Within a single-admin installation that exposes other
   jobs' *inputs* to a compromised converter, not credentials or the library. It also means the
   worker has no database access, so the lease/claim in PR #34's queue belongs to an application-side
   supervisor, which hands work over through the attempt directory (`request.json` →
   `result.json`, claimed by atomic rename) and observes a heartbeat file. If variant A is proved,
   PR #34's database-claiming worker stands unchanged.

### 9.2 The gate: every probe runs from inside the converter's own sandbox

| # | Probe | Required result |
| --- | --- | --- |
| 1 | Outbound TCP, UDP and DNS | All fail |
| 2 | Read the database file, `.artifacts`, `.items`, the application's source tree | All denied |
| 3 | Environment | Contains none of the application's variables or secrets |
| 4 | Write outside `attemptRoot` (including `inputRoot`) | Denied |
| 5 | Docker socket and any container-runtime endpoint | Absent |
| 6 | Fork bomb | Stopped by the PID limit; the application stays healthy |
| 7 | Memory bomb | The converter is killed, not the application; recorded as `resource_limit_exceeded` |
| 8 | Disk fill in `scratch/` and `output/` | Stops at the bound; recorded cleanly |
| 9 | Cancel while a child has called `setsid`, double-forked and detached | Every descendant is gone within the grace period |
| 10 | Signal, ptrace or read `/proc` of any application process | Denied or invisible |
| 11 | A converter run with `-Y` (Blender) or its scripting entry points | Cannot execute embedded scripts |

`preflight` re-runs the cheap subset (1, 2, 3, 4, 5) every time a worker starts and before every
job, and returns `ok: false` with `isolation_unavailable` on any failure.

```ts
export interface IsolationReport {
  readonly ok: boolean
  readonly checks: readonly { readonly name: string; readonly passed: boolean; readonly detail: string }[]
}
```

## 10. Routes

An explicit route is always run as asked. `auto` resolves by detected format from this fixed table
and never changes after a failure.

| Detected format | `auto` route | Explicit alternative |
| --- | --- | --- |
| `.blend` | `blender` | none |
| `.dwg`, `.dxf` | `acadrust` | `opencadstudio-step-occt` |
| `.step`, `.stp` | `occt` | none |
| `.glb`, `.stl` | existing browser-side path; not routed through this contract in v1 | none |

**`opencadstudio-step-occt` is an explicitly selected alternate, never a fallback.** In the one
tested case that could have called for a fallback, the direction was the opposite: `2004/Surface.dwg`
(`SURFACE` and `MESH` entities) converted in acadrust (6,289 triangles) and could not be opened by
OpenCADStudio at all (its headless runner reported "No drawing open" and exited 0). Across the whole
144-file corpus, 11 files produced geometry in both tools, 4 only in acadrust (all `3DFACE`,
`SURFACE` or `MESH` drawings: `2000/entities-3d`, `2004/Surface`, `r10/entities`,
`r11/entities-3d`), and **none only in OpenCADStudio**; the other 129 produced none in either. Its
actual reason to exist is to produce an exact STEP B-rep for a file both can open, which then
re-tessellates at any profile without re-reading the DWG.

Invocation is always a fixed argument vector built by the adapter from the resolved request: a
fixed executable, fixed adapter-owned scripts (Blender's `-Y` and a reviewed script that ships with
the application), and values taken only from validated request fields. The request cannot supply an
executable, a script, a flag or a path. The adapter never builds a shell string.

## 11. Changelog

- **1.0 (2026-12-17):** first version. Supersedes the adapter sketch that appeared in an earlier
  revision of the decision document, which used a single `sourcePath`, described the adapter as a
  pure function, offered Draco and a node-unbounded master, and named OpenCADStudio a fallback.
