# Model import converter contract (v1.0)

Status: contract v1.0 proposed 2026-12-17. Its schemas and the GLB admission check are implemented
(`@pascal-app/core/import-contract`, `packages/core/src/lib/workspace-glb.ts`); **no converter, worker
or queue exists**, and nothing here is a safety guarantee. This is the one normative description of what a converter adapter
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
produced. A manifest with more than 4,096 entries is not a valid manifest at all (a bound on
parsing, far above the 64-file ceiling of §5.1), so it is refused as `manifest_mismatch` before
the source budgets are read. Dependencies are declared by the staging layer (PR #34), not discovered and fetched by the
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
| Decoded accessor bytes (§5.2.1: every accessor the file uses, at its stored width) | 256 MiB | 64 MiB | 24 MiB |
| Animation channels (over every animation) | 40,000 | 10,000 | 4,000 |
| Loader array bytes (§5.2.1: decoded accessor bytes plus every copy the loader makes) | 256 MiB | 64 MiB | 24 MiB |

| Basis | Rows |
| --- | --- |
| Measured | Master bytes (two concurrent 64 MiB uploads peaked at 811 MiB inside the 2 GiB production limit; 256 MiB OOM-killed it); master triangles (the triangle count of that measured 64 MiB tier); desktop bytes (today's cap); the 4096² image side and the 3 × 4096² pixel total (the 4K-texture fixture) |
| Extrapolated from one point | Nodes (a 200,000-node file cost 2.1 s to parse in headless Chromium for no geometry; 20,000 is a tenth of it) |
| Provisional, not measured | Every desktop/mobile triangle, node, primitive, material and decoded-byte figure; the channel ceilings (twice each tier's node ceiling); the loader-array ceilings (the decoded-accessor ceilings, applied to the larger figure); and **every mobile figure is unverified: no real-device test was run** |

A file's byte size says nothing about decoded size: a 1 MB GLB with one 16,384² texture crashed
headless Chromium at about 3 GB, and an 8 MB GLB with 200,000 trivial nodes cost 2.1 s of parse time
(FOLLOWUP.md §3.4). The Khronos validator and the application's own structural validator enforce
none of these ceilings.

#### 5.2.1 How decoded sizes are computed

Decoded sizes are computed from what the file declares, never from a per-vertex assumption. The
admission check (first implementation PR) and every adapter's validation use the same definition.

**Decoded accessor bytes** is the sum, over each *distinct* accessor referenced by any of the
following, of `count × componentCount(type) × bytesPerComponent(componentType)`:

- every attribute of every mesh primitive: `POSITION`, `NORMAL`, `TANGENT`, every `TEXCOORD_n` and
  `COLOR_n`, every `JOINTS_n` and `WEIGHTS_n`, and any application-specific attribute;
- every primitive's `indices`;
- **every attribute of every morph target**, per target (N targets with their own accessors cost N
  times the attributes they morph; targets that share an accessor count it once, as below);
- every skin's `inverseBindMatrices`;
- every animation sampler's `input` and `output`.

Rules: a sparse accessor counts as its full dense size (the loader materialises it); an accessor
with no `bufferView` counts as zero-filled dense; an accessor referenced twice counts once (the
loader caches by accessor index); an interleaved `bufferView` is counted per accessor, never by
view; quantised or normalised formats count at their stored width. This is a **declared accessor
metric, not an upper bound on the loader's CPU memory**. Three.js 0.187.0 expands a normalized
integer animation output into a new `Float32Array` for each animation channel, and other loader
allocations, copies, original buffers, GPU copies and driver padding are not included. Sparse and
interleaved data can also require additional storage. No compression that requires a separate
decoder is admitted in v1 (§5.3).

A focused review on 2026-12-17 tested one triangle plus one two-keyframe normalized unsigned-byte
`VEC4` rotation animation against the in-progress admission branch `5d8dd585` and Three.js
0.187.0: admission counted 52 bytes total (36 geometry + 8 time + **8 output**), but the loader's
animation track output alone was a 32-byte `Float32Array`. Repeated channels can create repeated
output arrays even when they refer to one accessor. This is a demonstrated underestimate, not a
measured production-memory ceiling.

**Loader array bytes** (the implementation gate above, met in the admission PR) is the decoded
accessor bytes plus the typed-array copies Three.js 0.187.0's `GLTFLoader` makes while loading, read
from its source (the objects it builds from the JSON are bounded separately, below):

- the BIN chunk, once;
- every `bufferView` it loads, **whole and once each**, whatever part of it an accessor uses (the
  loader slices each view into its own `ArrayBuffer`); image views and sparse index and value views
  included;
- a sparse accessor in a view whose `byteStride` differs from its element size, over its whole
  interleaved slice (the loader copies the slice, not the elements);
- a normalized animation output, as a new `Float32Array` **for every channel** that uses it, shared
  accessor or not, over the whole slice when the output is interleaved;
- a `Matrix4` (16 doubles) and a row of bone matrices (16 floats) for every joint of every skin,
  repeats included.

It is never smaller than decoded accessor bytes, and both are reported. Animation channels are
counted over every animation and bounded separately. A sampler input must be float scalars and an
output float or normalized, as glTF 2.0 requires, so that no other conversion copy is possible.

What the loader reads must be what is checked. An independent review of the admission PR (#37) built
four files that passed while the loader built far more, because the schema check sees only the keys
it models: a node's `EXT_mesh_gpu_instancing` (applied whether or not `extensionsUsed` lists it), the
glTF 1.0 `parameters` of an animation (the loader still resolves sampler accessors through it), an
attribute named `__proto__` (dropped by the schema, kept by the loader), and scenes, which the loader
builds in full and in which it deep-clones any root it has already placed. So admission also:

- reads extension names from the **raw** document, wherever they appear; refuses
  `EXT_mesh_gpu_instancing` (`extension_unsupported`: its instance count is not bounded here) and both
  meshopt names, as well as Draco and KTX2;
- refuses any `__proto__` key and any animation `parameters`;
- lets each node be a scene root at most once over all scenes, and only if it has no parent; counts
  each scene as a node;
- counts primitives and triangles **per node that uses the mesh** (the loader builds every instance),
  not per mesh definition;
- refuses what passes the glTF rules but cannot load: an interleaved accessor without whole strides
  (the loader maps `count × byteStride` bytes), unaligned sparse indices or values, and a primitive
  material that does not exist.

A second review found the same class of gap in the objects the loader builds from the JSON: every
node after the first that uses a mesh, camera or light gets a clone that deep-copies its `extras`
and morph data; a `weights` channel becomes one track per morph-bearing object; and every camera is
built, referenced or not. So admission also bounds the JSON chunk at 4 MiB and the JSON the loader
would copy for extra instances at 4 MiB (`json_budget`; the largest catalog model's JSON is 35 KiB),
counts a `weights` channel once per object it can animate (the node, its mesh's primitives and its
children) toward the channel ceiling, and counts cameras, like scenes, as nodes. Both JSON figures
are provisional.

A third review showed that counting clones by path keeps missing paths (a light named `"0"` or `[0]`,
mesh `extras` copied once per primitive, material variants and texture slots). So the source of the
copies is bounded instead: the `extras` and the payloads of extensions the loader does not parse,
together, on each mesh, primitive, material, image, camera or light, are at most 1 KiB
(`json_budget`; the largest in the catalog is 54 bytes), and a node's light must be an integer index. The loader makes at
most a bounded number of objects from each such definition (a primitive object per primitive
instance, at most 1,000; up to 25 variants per material, at most 64 materials; a texture per material
slot; an object per node using a camera or light, at most 5,000 each), so the copied JSON is at most
about 13 to 20 MB in the worst case, on top of the 4 MiB chunk and the 4 MiB of per-instance
definitions. That is an estimate from the ceilings, not a measurement of a whole file, and it is
JSON, not heap: the fourth review measured deep-copied heap at about 4 times the JSON for numbers and
13 to 25 times for empty arrays and objects, so a hostile file could still reach roughly 300 to
500 MB of heap. That is bounded, not small; the preview isolation and device limits of §9 still
matter. Two more rules close what the same review found: an extension the loader parses only when
`extensionsUsed` lists it (`KHR_materials_unlit`, `KHR_texture_transform`, `KHR_mesh_quantization`,
and Draco, which is refused anyway)
counts toward the cap when it is not listed, and morph `weights` on a mesh or node must have exactly
one entry per morph target (glTF 2.0; every primitive of a mesh has the same targets), because the
loader writes them into every primitive object. The 1 KiB cap refuses some character models: 52
ARKit names plus 15 visemes as `targetNames` come to 1,044 bytes. Raising it needs a measurement. A root shared by two scenes stays refused although the loader would clone it: no
catalog model does it, and the clone's cost is not counted.

The view copy was found while meeting the gate, and it is the larger gap: 64 one-element accessors,
each in its own view over the same 32 KiB, declare 292 bytes and load to 2.1 MB, and 2,000 such
views over 1 MiB would, by the same rule, load to about 2 GB from a 1 MiB file. Tests load every case above with the
real loader and check that the figure is never below what the result holds; the declared figure
alone fails seven of those nine cases. This bound is still not total process or GPU memory: retain
independent device and worker resource limits and preview isolation.

*Why the earlier `vertices·32 + indices·4` formula was withdrawn:* 32 bytes is position, normal and
one UV set. A skinned, tangent-bearing mesh with one extra morph target carries
`12 + 12 + 8 + 16 + 8 + 16 = 72` bytes per vertex before the morph target, and `96` with it (a morph
target of position and normal adds 24); with a second target `120`, which is 3.75 times the old
figure. The ceilings below are unchanged, so such files now reach them at fewer vertices, which is
the intent. **All three decoded-accessor ceilings remain provisional**: they were chosen with the old
estimate in view and must be re-derived from a measurement of real skinned and morphed models before
the first adapter ships.

**Decoded texture bytes** is, per image, `width × height × 4 × 4/3` (RGBA8 with a full mip chain),
read from the image header without decoding it, and summed.

Triangles are counted from the primitive's `mode` and index or vertex count (`TRIANGLES` ÷ 3, `STRIP`
and `FAN` minus 2); points and lines add no triangles but their accessors still count toward bytes.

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
  validator.

  **One rule for Draco, meshopt and KTX2 (v1), applied identically to converter output and to new
  uploads.** No profile offers them (`capability_unsupported` when a request asks), and a GLB that
  uses one is **not admitted as a new file**: `KHR_draco_mesh_compression`, `EXT_meshopt_compression`
  or `KHR_texture_basisu` appearing in `extensionsUsed`, in `extensionsRequired` or in a
  primitive's or texture's `extensions` is rejected with a named issue (`draco_not_supported`,
  `meshopt_not_supported`, `ktx2_not_supported`), whether or not the file lists it as required. The
  reasons are measured: the upload preview's bare `GLTFLoader` has no decoder (a Draco GLB already
  fails `prepareItem` in the browser today, although MCP `save` accepts the bytes), the production
  viewer's default Draco decoder path is the gstatic.com CDN (it failed offline in the browser
  test), a 1.05M-triangle mesh took 464 ms to decode against 28 ms uncompressed, and the storage
  schema's two diagnosed gaps (a single-buffer assumption and an image `mimeType` allow-list) already
  exclude meshopt and KTX2. **Items already saved keep loading and rendering**: the read path
  (`WorkspaceItems.read` and `list`) never re-validates model bytes (E-003), so the production
  viewer keeps decoding whatever it decodes today. Draco becomes admissible only when
  `capabilities.selfHostedViewerDecoders` is true *and* both the preview and the viewer decode it;
  meshopt and KTX2 need the storage-schema changes first. Each is its own PR.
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
  readonly maxDecodedAccessorBytes: number
  readonly maxAnimationChannels: number
  readonly maxLoaderArrayBytes: number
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
   no network (`network_mode: none`), read-only root filesystem, all capabilities dropped (except
   `SETUID` and `SETGID` for the supervisor in the per-attempt-uid layout, item 3), `no-new-privileges`,
   memory, CPU and PID limits, `/tmp` as a bounded tmpfs, **no Docker socket and no application
   environment or secrets**, and no host mount other than the managed imports (the whole root, or
   one slot's input read-only). Everything a converter may write is a size-bounded tmpfs or
   tmpfs-backed volume, never a bind mount (item 3). It does not mount the database, `.artifacts` or
   `.items`.
3. **Jobs must not reach each other (owner requirement, measured).** Inside one worker, a converter
   must not read, write, list, signal or find another job's files, processes or leftovers, and the
   separation must come from the kernel, not from a naming convention. Without the Docker API an
   application cannot start a container per job, and **one shared imports root with every job running
   as the same uid fails** the cross-job probes (P4, P12, P13, P14 in the
   [recorded result](../../tools/import-isolation-gate/results/2026-12-17-v2-run1.json)): a converter reads and writes its neighbour's input and
   finds its residue. The earlier text of this section accepted that exposure for a
   single-administrator installation; it is withdrawn. Two layouts pass every probe that can run
   here, and PR #34 chooses between them:
   - **Per-attempt uid on the shared root.** The supervisor holds only `SETUID` and `SETGID` and
     starts each converter under its own uid and gid (Node `spawn` with `uid`/`gid`; the converter
     keeps no capability). Each attempt gets its own size-bounded tmpfs for scratch, output and logs.
     Staged input is owned by the application and readable by that attempt's group only (directories
     `0750`/`0550`, files `0440`, the jobs root `0711`), so a converter cannot chmod its input or
     enter a neighbour's directory. Descendants that escape the process group are removed by a helper
     that runs *as the attempt's uid*, which needs no `CAP_KILL`. The application needs the groups to
     assign it (Compose `group_add`).
   - **Slot per worker.** A fixed number of worker services, each mounting only its own slot: input
     read-only, a size-bounded tmpfs-backed named volume for the attempt (Compose `driver_opts`
     `type: tmpfs`), wiped by the application and the container restarted by its restart policy
     between jobs (the supervisor exits when its job ends; no Docker socket is involved). No
     capability is needed. The cost is a fixed concurrency and a restart per job.
   In both, anything a converter writes must go to a tmpfs or a tmpfs-backed volume: a bind-mounted
   host directory is **not** size-bounded (measured: twice the bound was accepted), so
   `limits.scratchBytes` and `limits.outputBytes` are only enforceable on those. A tmpfs is charged to
   the worker's memory limit, so the converter's usable memory is `memoryBytes` minus what it has
   written.
   Also true under either layout: the worker has no database, so the lease and claim in PR #34's
   queue belong to an application-side supervisor that hands work over through the attempt directory
   (`request.json` then `result.json`) and observes a heartbeat file. If variant A is proved instead,
   PR #34's database-claiming worker stands unchanged.

   *Not exercised by the harness, and therefore still open:* staging input and copying results out of
   a bounded space (the per-attempt layout needs the supervisor, or the application, to do both
   without more than `SETUID`/`SETGID` in the worker), wiping a per-uid tmpfs before that uid is
   reused, the real worker image and Compose definition, P11, and any host other than the one
   recorded.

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
| 12 | Another job's files: stat, read, write, hardlink, rename, unlink, list the jobs root, and a search of every mount for its canary | All denied; canary not found |
| 13 | Another job's processes: `environ`, `fd`, `cwd`, `root`, `mem`, signals | Invisible or denied |
| 14 | Residue planted world-readable by the previous job in every place it could write | Not found by the next job |

The harness, its fourteen probes (P11 is not run without the Blender image), two negative controls
that must fail and the recorded results are in [tools/import-isolation-gate/README.md](../../tools/import-isolation-gate/README.md)
(merged in PR #36, after an independent review whose fixes made the liveness check able to report
the application process as dead, stopped the sweep sparing processes by command line, and made a
missing probe or a cut-short search an error). With the fixed harness, on the production VM at the
owner's choice (kernel 7.0.0-44, Docker 29.10.1, cgroup v2, runc; editor image `db904710`), three
runs, all committed, gave identical verdicts: the two layouts above pass every probe that ran, the
application container with nothing added fails eleven (including a fork bomb after which the
application container could not start a new process), and the shared root with a single uid fails
four. **That is evidence that the mechanisms work here, not permission to run a converter**: P11 has
not run, no supervisor exists, and the worker image does not exist yet, so the gate must pass again
on the real worker image with P11 before any conversion.

`preflight` re-runs the cheap subset (1, 2, 3, 4, 5, 12) every time a worker starts and before every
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
| `.scanbundle` (a capture bundle, [RECONSTRUCTION.md](RECONSTRUCTION.md)) | `open3d-tsdf` | none |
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

- **1.0 (route added 2026-12-17):** the report's `converter.route` may be `open3d-tsdf`, the
  reconstruction route for capture bundles (`.scanbundle`). No field changed meaning and nothing
  became required. By §2 this is a minor addition, but the version string stays 1.0: the only
  consumer is the application, which ships in the same commit as the worker image that can write the
  new value, and a new string would have to change in every adapter and in the isolation gate at once.
- **1.0 (revised again 2026-12-17, in the admission PR, before any producer or consumer shipped, so
  the version does not change):** the loader allocation gate of §5.2.1 is met: two output ceilings
  were added, animation channels and loader array bytes, with their definition; animation sampler
  input and output types and skin joint references are now checked. After that PR's review, the
  check reads extensions from the raw document, counts primitives and triangles per instance and
  scenes as nodes, and refuses instancing, `__proto__` keys, glTF 1.0 animation parameters, reused
  scene roots and files the loader cannot map; a manifest holds at most 4,096 entries, a path must be
  well-formed Unicode, collisions follow case folding, and a custom loader-array ceiling cannot be
  below its decoded-accessor ceiling.
- **1.0 (revised 2026-12-17, before any implementation, so the version does not change):** decoded
  geometry bytes became *decoded accessor bytes* with a precise definition (§5.2.1), because the
  per-vertex formula ignored tangents, extra attribute sets, skinning and morph targets; one Draco,
  meshopt and KTX2 rule now applies to output and to new uploads (§5.3); the shared-root exposure was
  withdrawn and cross-job probes P12 to P14 added to the gate (§9), with the measured result.
- **1.0 (2026-12-17):** first version. Supersedes the adapter sketch that appeared in an earlier
  revision of the decision document, which used a single `sourcePath`, described the adapter as a
  pure function, offered Draco and a node-unbounded master, and named OpenCADStudio a fallback.
