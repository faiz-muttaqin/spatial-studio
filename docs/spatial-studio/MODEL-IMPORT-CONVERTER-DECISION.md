# Model import: converter decision and integration contract

Status: finalizes converter selection for the research started in
[MODEL-IMPORT-BENCHMARK-NEXT.md](MODEL-IMPORT-BENCHMARK-NEXT.md) and measured in
[MODEL-IMPORT-BENCHMARK.md](MODEL-IMPORT-BENCHMARK.md) and
[MODEL-IMPORT-BENCHMARK-FOLLOWUP.md](MODEL-IMPORT-BENCHMARK-FOLLOWUP.md). This document is the
decision, the profiles, and the integration contract those reports' evidence supports — it adds no
new measurements of its own beyond what §2 and the linked reports already cite. It targets
[PR #34](https://github.com/faiz-muttaqin/spatial-studio/pull/34)'s proposed asset-import
lifecycle without depending on its unmerged code, and does not implement, deploy, merge, or
change any production limit or runtime dependency. Everything measured ran in disposable,
offline, resource-capped environments; the running `spatial-studio-editor-1` /
`spatial-studio-mcp-1` containers were untouched throughout and were reconfirmed healthy after
every experiment this document cites.

## 1. Final converter selection

| Role | Tool | Input | Confirmed in |
| --- | --- | --- | --- |
| Primary | Blender 5.0.1 CLI, headless, `export_apply=True` + an in-memory unit-scale fix | `.blend` | BENCHMARK.md, FOLLOWUP.md §2 |
| Primary | acadrust 0.6.9, direct DWG/DXF→GLB (`export_document`, or `export_document_by_entity` + `assemble_glb` when per-part hierarchy matters) | `.dwg`/`.dxf` with `3DSOLID`/`REGION`/`BODY`/`SURFACE`/`MESH`/`3DFACE` | FOLLOWUP.md §1, §8.1 |
| Primary | OCCT 7.8.1, STEP→GLB/STL (`STEPCAFControl_Reader` → `BRepMesh_IncrementalMesh` → `RWGltf_CafWriter`/`StlAPI_Writer`) | `.step`/`.stp` | FOLLOWUP.md §1.7 |
| Optional, advanced/fallback | OpenCADStudio (+ Solidcore), headless `STEPOUT`/`STLOUT`, feeding the OCCT STEP route | `.dwg`/`.dxf` where acadrust cannot convert a file (non-solid 3D entities) or where exact-B-rep provenance is wanted as the master artifact | FOLLOWUP.md §1.4, §1.6 |
| Delivery-variant optimization | glTF-Transform (`quantize`, `dedup`, `draco`) | any GLB | FOLLOWUP.md §4 |
| Unchanged | Existing browser-side GLB/STL import (`apps/editor/lib/import-item.ts`) | self-contained `.glb`/`.stl` a person already has | OBJECTS.md, unchanged by this document |

Not selected as mandatory dependencies, with the specific reason each was excluded:

- **FreeCAD** — produced byte-identical meshes to OCCT's own default tessellation tier on every
  synthetic STEP fixture tried (FOLLOWUP.md §1.7), at 3–4× the process weight (130–160 MiB RSS,
  pulls in Python and a UI-adjacent dependency stack) and no measured fidelity benefit. Not
  excluded as *incapable* — excluded as *redundant* for the tessellation step this pipeline needs.
  Revisit only if a feature beyond raw STEP tessellation (sketches, constraints, its own extra
  format imports) becomes a real requirement.
- **dwg-rs** — rejected outright, not merely deprioritized. Its own source already said it
  silently skips unsupported entities; this research additionally found that on every real
  `3DSOLID` drawing it reported nonzero "triangle primitives" for, **scoring against independent
  ground truth found zero of those triangles inside the real solid's bounds** (FOLLOWUP.md §1.5).
  A nonzero triangle count from this tool is not evidence of a located solid, let alone a correct
  one.
- **LibreDWG (native)** and **libredwg-web (WASM)** — kept as inspection/DXF-export tools only
  (`dwg2dxf`, entity inventory, GPL-distribution-obligation review), never as a 3D solid
  converter; neither tessellates ACIS geometry at all. GPL-3.0-or-later; review distribution
  obligations independently before bundling either into a shipped image.
- **Assimp** — rejected for `.blend` specifically: it opened only the three pre-2.80 legacy
  fixtures in this research's corpus and failed on every file a current Blender writes, compressed
  or not (FOLLOWUP.md §2.5). Not evaluated here for any other format it supports.
- **HOOPS Exchange, ODA, CAD Exchanger, Spatial 3D InterOp** — not evaluated; no lawful evaluation
  access was already available, and none was purchased or accessed, per instructions. If a future
  blocker (an unsupported proprietary CAD format, for instance) makes one of these look necessary,
  that is a new decision requiring its own license and cost review, not an extension of this one.
- **Solidcore, standalone** — not applicable; it has no DWG/DXF reader of its own (FOLLOWUP.md
  §1.1). It is pulled in as OpenCADStudio's dependency, never invoked directly.

### 1.1 Licenses, redistribution and deployment

| Tool | License | Redistribution note | Installed/binary size | Runtime deps | Build complexity |
| --- | --- | --- | --- | --- | --- |
| Blender 5.0.1 | GPL-3.0-or-later | Running it as a conversion worker and shipping its own output does not itself trigger GPL obligations on the rest of the application (same analysis as upstream's existing script-runner note); bundling/modifying Blender itself would. | ~1.9 GB trial image (Ubuntu + Blender + NumPy, not size-optimized) | None beyond the pinned OS/Python packages already in that image | Install a published Blender release; no source build |
| acadrust 0.6.9 | MPL-2.0 | File-level copyleft: modifying one of acadrust's own source files requires sharing that file's changes; it does not extend to the rest of the application. Simplest license posture of any candidate here. | `dwg2glb` release binary: 11.9 MB | None (statically-ish linked Rust binary; only glibc/libgcc at runtime) | `cargo build --release`, needed non-default profile settings (`lto=false`, `codegen-units=16`) to fit a capped CI container; ~5 min once dependencies are cached |
| OCCT 7.8.1 | LGPL-2.1, with a header-embedding exception (confirmed from the Debian package's own `copyright` file, not assumed from the project's marketing page) | Dynamic linking under LGPL does not require relicensing the application; do not statically link without separate review. | ~75 MiB installed across the 6 runtime library packages used (`libocct-{foundation,modeling-data,modeling-algorithms,ocaf,data-exchange,visualization}-7.8`), ~88 MB downloaded including transitive deps | `libocct-*-7.8` runtime packages only (no dev headers needed at runtime) | A ~60-line purpose-built converter (`env/occt_convert.cpp`) compiles in seconds against the Debian package's headers; no OCCT source build needed |
| OpenCADStudio (+ Solidcore) | GPL-3.0-or-later (app); Apache-2.0 (Solidcore itself, confirmed from its own `Cargo.toml`, not the GPL this research's own earlier handoff guessed) | The *app's* license is binding for this pipeline since Solidcore alone has no DWG reader; redistributing a built OpenCADStudio binary (even headless-only) is a GPL-3.0 redistribution. | Release binary: ~365 MiB (desktop-app binary run headless; i18n catalogs, fonts and icon tables are compiled in regardless of headless use) | None beyond glibc/libgcc at runtime (statically-ish linked) | **The expensive one**: needed non-default profile settings (`lto=false`, `codegen-units=64`) to fit a 10 GiB capped build container; 105 minutes on 2 vCPU even so. One-time CI image cost, not a per-conversion cost, but real — budget for it explicitly if this pipeline is kept in CI. |
| glTF-Transform 4.5.1 (+ draco3dgltf, meshoptimizer) | MIT (glTF-Transform, meshoptimizer); Apache-2.0 (Draco) | No redistribution obligations beyond notice/license-file inclusion. | A locked `node_modules` tree, pinned in `env/gltf/package-lock.json`; the image built from it is ~556 MB (includes the full Node base image) | Node 22 (already the application's own runtime) | `npm ci` against a pinned lockfile; no native build step for the packages this pipeline actually uses |

None of these additions change the application's *mandatory* runtime dependency set as experienced
by a browser user or an MCP client — they are invoked only by an isolated conversion worker
(§4), never loaded into the Next.js server process or the browser bundle.

## 2. Evidence closing the fidelity gaps this decision depends on

Full detail in the linked reports; summarized here as the specific claims this decision relies on,
each with its measured support:

| Claim this decision relies on | Evidence |
| --- | --- |
| acadrust and the STEP route are both dimensionally correct (≤0.0008 mm deviation) on real AutoCAD solids, **including one with two genuinely holed faces** | BENCHMARK-FOLLOWUP.md §1.3, corrected in §8 of the same document (a stale claim in this document's own first draft said the holed solid was unscored; it was not — see the correction) |
| acadrust covers all 11 real `3DSOLID` drawings in the available corpus; OpenCADStudio covers the same 11 but reproducibly fails to open the corpus's one non-solid (`SURFACE`/`MESH`) drawing, which acadrust converts | BENCHMARK-FOLLOWUP.md §1.4 |
| dwg-rs must not be used for solids: nonzero "triangle primitives" on 9/11 real solids, zero of them inside the real solid's bounds on every file scored | BENCHMARK-FOLLOWUP.md §1.5 |
| OCCT's own tessellation tolerance tiers behave monotonically and predictably (sphere: 0.74 → 0.20 → 0.013 mm deviation from coarse to fine); FreeCAD matches OCCT's default tier exactly | BENCHMARK-FOLLOWUP.md §1.7 |
| STEP assemblies preserve node hierarchy, per-part color and pivots through both OCCT and FreeCAD | BENCHMARK-FOLLOWUP.md §1.7 |
| acadrust's own CLI flattens all hierarchy to one mesh; its library API can preserve one node per top-level modelspace entity, but **not** per nested block definition | BENCHMARK-FOLLOWUP.md §8.1, measured on a real 57-solid drawing and a purpose-built nested-block fixture |
| Draco is schema-compatible with today's storage validator; `EXT_meshopt_compression` and KTX2 are not, for two distinct, source-confirmed reasons; the production *viewer* (as opposed to the upload-preview path) already decodes all three | BENCHMARK-FOLLOWUP.md §4.1, §8.3 |
| Blender's centimeter-scale unit bug is root-caused (`scale_length` is never baked by the exporter) and a fix is verified, including on a parented, animated fixture | BENCHMARK-FOLLOWUP.md §2.1 |
| A chained (multi-level) Blender library link can silently drop the deepest-linked object, undetectable from the final file alone; hidden objects (`hide_render`/`hide_viewport`) are included in an export by default | BENCHMARK-FOLLOWUP.md §8.4 |
| No XREF-bearing DWG/DXF exists anywhere in the 318-file corpus used throughout this research (confirmed with ezdxf's own `is_xref` flag, not a text search) | BENCHMARK-FOLLOWUP.md §8 footnote, §7 |
| Output-size tiers to 256 MiB, and a texture-pixel-dimension gap that crashes a browser independent of file size, are measured against disposable, derived copies of the editor image, never the running deployment | BENCHMARK-FOLLOWUP.md §3 |

## 3. Remaining limitations and blockers (do not plan around these as solved)

- **Nested-block/assembly hierarchy from DWG specifically** is capped at "one node per top-level
  modelspace entity" by acadrust (§2 above); a cabinet authored as nested blocks *within one block
  definition*, rather than as separate top-level inserts, will arrive as a single node from either
  acadrust API. The STEP route's hierarchy guarantee is proven on an OCCT-authored assembly, not
  on a DWG block hierarchy converted via OpenCADStudio specifically (not retested, a deliberate
  cost/value call: rebuilding OpenCADStudio again costs 105 minutes and was judged unlikely to
  change this decision).
- **XREF (external references)** are completely untested — none exist in the available corpus.
  Treat any drawing with an XREF as unsupported until a real fixture becomes available and is
  tested; do not assume either success or graceful failure.
- **KTX2 and `EXT_meshopt_compression` delivery variants are blocked by the storage validator**,
  not by the production viewer (§2 above, FOLLOWUP.md §4.1, §8.3). Shipping either requires closing
  the two specific, already-diagnosed schema gaps first (the single-buffer tuple assumption; the
  image `mimeType` enum).
- **Mobile/real-device performance is entirely unverified.** Every size/load measurement in this
  research ran on headless desktop Chromium with software (SwiftShader) rendering. This is
  explicitly **not** a substitute for a real Android or iOS device test, and none is claimed. Any
  mobile budget in §4 below is an engineering placeholder until a real device runs one of these
  pipelines' output.
- **The existing structural GLB validator** (`packages/core/src/lib/workspace-glb.ts`) has three
  confirmed gaps independent of this converter work (node cycles, unknown required extensions, and
  a newly found one — an accessor's `bufferView` index and declared size are never checked against
  the real buffer views; FOLLOWUP.md §3.2). A converter's own output validation (§4.4 below) must
  not rely on that validator alone to prove an output is safe to publish.
- **The entity-coverage ledger method** (FOLLOWUP.md §8.2) needs a caller to understand each
  converter's own warning-category taxonomy, not just diff raw entity-type names against it; this
  document's acceptance tests (§7) encode that understanding where it currently exists, but a new
  converter or format added later needs the same care repeated, not assumed transferable.

## 4. Conversion profiles

Every profile is an explicit, named, versioned bundle of parameters — never an unlabeled "best
guess" the converter picks silently. A profile determines tessellation tolerance (DWG/STEP),
Blender export policy, texture/triangle/node budgets, and compression policy for delivery
variants. **No profile silently simplifies geometry**: any triangle reduction, texture resize or
compression the profile applies is recorded in the output's own report (§5.6) with its ratio and
measured deviation; "balanced" and "lightweight" differ in how aggressive that budget is, never in
whether the result is disclosed.

| Profile | Tessellation (DWG/STEP) | Geometry error budget | Texture cap | Triangle/node budget | Compression policy | Typical output-size target |
| --- | --- | --- | --- | --- | --- | --- |
| **preserve-detail** | Linear deflection = min(0.05 mm, 0.05% of the model's smallest dimension), angular = 5° (matches OCCT's measured "fine" tier, FOLLOWUP.md §1.7) | Report actual max deviation; no upper bound enforced, only disclosed | 4096×4096 per image, uncompressed | No simplification; a hard triangle ceiling only as a safety stop (10,000,000), not a target | Lossless only: `quantize` + `dedup` (both schema-compatible today, §2); no Draco by default (keeps the file trivially editable downstream), available as an explicit option | **Master only** — not a delivery target. Typically far over 16 MiB; stored separately from any delivery variant (§4.1). |
| **balanced** (default) | Linear deflection = 0.1 mm, angular = 20° (OCCT's measured "default" tier: ≤0.1 mm deviation on every synthetic fixture tried, §1.7) | Reject only if measured max deviation exceeds max(1 mm, 0.5% of the model's largest dimension); otherwise publish with the number disclosed | 2048×2048 per image | Soft target ≤300,000 triangles, ≤20,000 nodes (FOLLOWUP.md §6); simplify only if exceeded, and only by the measured amount needed, reporting the ratio and resulting deviation (§4.2 of the followup report: `gltfpack -si`/`gltf-transform simplify` at a stated ratio, never the unlabeled `optimize` preset, which silently chooses its own ratio) | `quantize` + `dedup` + `draco` (schema-compatible today); KTX2/meshopt only once the storage-schema gaps in §3 are closed | ≤16 MiB (today's production cap) |
| **lightweight/mobile** | Linear deflection = 0.5 mm, angular = 30° (between OCCT's measured "coarse" tier — which showed 0.5–0.9 mm deviation on curved fixtures, FOLLOWUP.md §1.7 — and "default"; chosen to keep deviation disclosed and bounded rather than accepting "coarse" blindly) | Reject if measured max deviation exceeds max(3 mm, 1% of the model's largest dimension) | 1024×1024 per image | Soft target ≤100,000 triangles, ≤5,000 nodes (placeholder, **unverified on a real device**, FOLLOWUP.md §6) | Same as balanced; KTX2 is the natural fit for this profile's texture budget once unblocked, flagged as a known future improvement, not assumed available today | ≤8 MiB (placeholder, **unverified**) |
| **custom** | Any explicit numeric value for every field above, required (no silent default substitution) | Caller-specified; the adapter still measures and discloses the actual result | Caller-specified | Caller-specified | Caller-specified, validated against the schema-compatibility table in §3 before being accepted (reject up front rather than silently falling back) | Caller-specified |

### 4.1 Source, master, delivery and collider outputs are distinct artifacts

- **Source**: the original upload (`.blend`/`.dwg`/`.step`/`.glb`/`.stl`), retained immutably with
  its hash, exactly as uploaded. Never regenerated, never "corrected" in place (unit mismatches,
  for instance, are reported, never silently rewritten into the source).
- **Master**: the fullest-detail conversion this pipeline can produce (`preserve-detail` profile,
  or the exact STEP B-rep itself when the route went through STEP). Kept for future re-conversion
  at a different profile without re-uploading. Explicit resource limit: **64 MiB**, gated on the
  concurrency guard in §4.2 of the followup report (measured safe at 2 concurrent uploads inside
  the production 2 GiB memory limit at that size; 256 MiB measured to OOM the same container at
  only 2 concurrent). This is a ceiling, not a target — most masters will be far smaller. Never
  unbounded: an unlimited master size was explicitly rejected by the measurements in FOLLOWUP.md
  §3.3.
- **Delivery**: one or more profile-specific variants (`balanced`, `lightweight/mobile`, or a
  named `custom`) actually loaded by the application at runtime. Bound by the profile's own
  byte/triangle/node targets above. A smaller delivery file is not assumed cheaper to decode or
  render purely because it is smaller — see the texture-pixel-dimension and node-count costs
  measured independently of byte size in FOLLOWUP.md §3.4 (a 1 MB file with one oversized texture
  crashed a browser; an 8 MB file with 200,000 trivial nodes cost 2.1 s of parse time for
  essentially no geometry). A profile's budget therefore caps triangles, textures *and* nodes
  independently, never bytes alone.
- **Collider** (optional, out of scope for this conversion pipeline's first phase): a further
  simplified variant for physics/clearance checks, explicitly distinct from any visual delivery
  variant. Not addressed further here; left for the carry/clearance work OBJECTS.md's stage 4
  already scopes separately.

Node count ceilings are capped **independent of the byte or triangle budget**, per the same
evidence (FOLLOWUP.md §3.4's 200,000-node, 8 MB, near-zero-triangle fixture).

## 5. Converter adapter contract (for PR #34)

A small, deterministic, strongly-typed interface — never an arbitrary shell command string, a
caller-supplied path outside a job's own scratch directory, or a caller-chosen executable. The
adapter is a pure function of its inputs: same input bytes, same options, same pinned
converter/image digest ⇒ the same output (modulo wall-clock/resource-usage fields). It owns
**only** format detection, conversion execution, and reporting; it does not open network
connections, read credentials, or touch anything outside the job-specific directories it is given.

```ts
/** One conversion attempt. Constructed by the caller (PR #34's job orchestrator); the adapter
 * never invents its own job or file identifiers. */
interface ConversionRequest {
  /** Absolute path to the already-staged, already-hashed, read-only source file. The adapter
   * never writes to this path or to anything outside `scratchDir`/`outputDir`. */
  readonly sourcePath: string
  /** SHA-256 the caller already computed for `sourcePath`; the adapter verifies it matches before
   * doing any work and fails closed (`source_hash_mismatch`) if not. */
  readonly sourceSha256: string
  /** A read-only, size-bounded, per-job scratch directory for anything the converter needs to
   * extract (textures, linked libraries) — never a shared or project directory. */
  readonly scratchDir: string
  /** Where output files are written; created empty by the caller, owned exclusively by this job. */
  readonly outputDir: string
  /** One of "preserve-detail" | "balanced" | "lightweight-mobile" | "custom"; §4 above. */
  readonly profile: ConversionProfile
  /** Required, fully resolved values when `profile.kind === "custom"`; absent otherwise — the
   * adapter rejects a request that omits a required custom field rather than substituting a
   * default silently. */
  readonly customParameters?: CustomProfileParameters
  /** Hard ceiling on wall-clock time; the adapter cancels its own subprocess tree and reports
   * `timeout` rather than relying on the caller to kill it. */
  readonly timeoutMs: number
  /** Hard ceilings the adapter enforces on the converter subprocess itself (not just advisory):
   * memory (bytes), CPU time (ms), process count, output bytes, log bytes. Exceeding any one is a
   * `resource_limit_exceeded` failure, not a partial/best-effort output. */
  readonly limits: ResourceLimits
  /** Caller-supplied cancellation signal; the adapter must terminate the whole subprocess tree
   * (not just its direct child) within a bounded grace period and report `cancelled`. */
  readonly signal: AbortSignal
}

type ConversionProfile =
  | { kind: 'preserve-detail' | 'balanced' | 'lightweight-mobile' }
  | { kind: 'custom' }

interface CustomProfileParameters {
  readonly tessellationLinearDeflectionMm: number
  readonly tessellationAngularDeflectionDeg: number
  readonly maxDeviationMm: number
  readonly maxTextureDimensionPx: number
  readonly maxTriangles: number
  readonly maxNodes: number
  readonly compression: 'none' | 'quantize' | 'quantize+draco'
  // meshopt/KTX2 intentionally absent until the schema gaps in §3 are closed; a caller asking
  // for either gets a capability_unsupported failure, not a silent downgrade.
}

interface ResourceLimits {
  readonly memoryBytes: number
  readonly cpuTimeMs: number
  readonly maxProcesses: number
  readonly maxOutputBytes: number
  readonly maxLogBytes: number
}

/** What capability_check (below) and every conversion both report, before and after the fact. */
interface InputCapabilities {
  readonly detectedFormat: 'blend' | 'dwg' | 'dxf' | 'step' | 'glb' | 'stl' | 'unknown'
  /** True only when this adapter has a converter registered for the detected format; a caller
   * must check this before calling `convert`, not infer it from a failed attempt. */
  readonly supported: boolean
  /** Entity/object/block inventory the input inspection step can determine cheaply, before a full
   * conversion — e.g. DWG entity-type counts (FOLLOWUP.md §8.2's coverage-ledger method), Blender
   * object/modifier/library inventory. Format-specific; never silently merged across formats. */
  readonly inventory: Record<string, number>
  /** Dependency bundles this input references that are not embedded in the file itself — Blender
   * linked libraries, DWG external references (XREF; always empty today, §3 — no fixture exists
   * to prove this path works), missing textures. Each entry names what is referenced and whether
   * the adapter can see it is present. */
  readonly externalDependencies: readonly ExternalDependency[]
  /** Converter(s) this adapter would choose for this input/profile combination, in preference
   * order, so a caller can show "what will run" before committing to a conversion job. */
  readonly candidateConverters: readonly ConverterIdentity[]
}

interface ExternalDependency {
  readonly kind: 'blender-library' | 'blender-image' | 'dwg-xref'
  readonly reference: string
  readonly resolved: boolean
}

interface ConverterIdentity {
  readonly name: 'blender' | 'acadrust' | 'occt' | 'opencadstudio-step' | 'gltf-transform'
  /** Exact pinned version/commit and, where applicable, the image digest — always present, never
   * "latest" or omitted (FOLLOWUP.md's own pinning discipline, carried into the contract). */
  readonly version: string
  readonly imageDigest?: string
}

interface ConversionResult {
  readonly status: ConversionStatus
  /** Present only when `status` is a terminal success or review-ready state. */
  readonly outputs?: readonly ConversionOutput[]
  readonly report: ConversionReport
  /** Present only on failure; see `FailureCode` — always structured, never a bare message string
   * a caller has to pattern-match. */
  readonly failure?: { code: FailureCode; detail: string }
}

type ConversionStatus =
  | 'converted'        // succeeded; outputs present, warnings may still be non-empty
  | 'review_required'  // succeeded structurally, but a warning crosses a threshold this adapter
                        // does not resolve itself (e.g. unresolved external dependency, deviation
                        // over budget) — never auto-published; §5's "safe to publish" flag is false
  | 'failed'
  | 'timed_out'
  | 'cancelled'

interface ConversionOutput {
  readonly role: 'master' | 'delivery' | 'preview-render' | 'report'
  readonly path: string
  readonly bytes: number
  readonly sha256: string
  readonly mimeType: string
}

/** Everything a caller needs to decide whether an output is safe to review or publish, without
 * re-deriving it from the raw files. Always present, even on failure (partially filled). */
interface ConversionReport {
  readonly converter: ConverterIdentity
  /** The exact profile and resolved parameters used — a `custom` profile's caller-supplied values
   * echoed back, a named profile's resolved numeric values filled in, so the report is
   * self-contained even if the named profile's own defaults change later. */
  readonly resolvedParameters: CustomProfileParameters
  readonly sourceSha256: string
  readonly outputHashes: Record<string, string>
  /** The application's own Git SHA at the time of conversion, for provenance (matches the
   * existing `PASCAL_RUNTIME_VERSION` convention already used for `/api/health`). */
  readonly applicationGitSha: string
  readonly startedAt: string
  readonly finishedAt: string
  readonly wallTimeMs: number
  readonly peakMemoryBytes: number
  /** Coverage ledger (FOLLOWUP.md §8.2): every source entity/object type the input inspection
   * found, and whether each is accounted for in the output, a named warning, or neither — the
   * last case is the one a caller must treat as a possible silent loss and block publish on. */
  readonly coverage: readonly CoverageEntry[]
  readonly warnings: readonly ConversionWarning[]
  /** Only present when an independent geometric check ran (closed-form reference, or a
   * re-import comparison as in `tools/model-import/blender_compare.py`); absent, not zero, when
   * no such check was possible for this input — a caller must not treat "absent" as "passed." */
  readonly fidelity?: FidelityCheck
  /** True only when every coverage entry resolved, no warning crosses the profile's own
   * threshold, and (if present) `fidelity` is within the profile's error budget. A caller must
   * still let a person look before an actual publish; this flag gates automatic review-ready
   * status, not automatic publication (publication itself is PR #34's responsibility, never this
   * adapter's). */
  readonly safeToReview: boolean
}

interface CoverageEntry {
  readonly entityType: string
  readonly count: number
  readonly accounting: 'in-output' | 'warned' | 'expected-non-visual' | 'unaccounted'
}

interface ConversionWarning {
  readonly code: string
  readonly message: string
  readonly severity: 'info' | 'review' | 'block'
}

interface FidelityCheck {
  readonly method: 'closed-form-reference' | 'reimport-comparison'
  readonly maxDeviationMm: number
  readonly volumeErrorPct?: number
  readonly withinProfileBudget: boolean
}

/** Progress is best-effort and format-specific; a converter that cannot report meaningful
 * progress (most of these are single-shot batch processes, not streaming ones) reports only
 * `started`/`finished` — callers must treat an absent progress stream as normal, not an error. */
interface ConversionProgressEvent {
  readonly stage: 'inspecting' | 'converting' | 'validating' | 'done'
  readonly fractionComplete?: number
}

type FailureCode =
  | 'unsupported_format'
  | 'source_hash_mismatch'
  | 'converter_crashed'
  | 'resource_limit_exceeded'
  | 'timeout'
  | 'cancelled'
  | 'capability_unsupported'   // e.g. a custom profile asking for KTX2/meshopt today
  | 'output_validation_failed'
  | 'internal_error'

interface ConverterAdapter {
  /** Cheap, no full conversion: format detection + the inventory/external-dependency/candidate-
   * converter fields of InputCapabilities. Always safe to call before committing resources. */
  inspect(sourcePath: string, sourceSha256: string): Promise<InputCapabilities>
  /** The one conversion entry point. Never throws for an expected failure mode (all of
   * `FailureCode`); only throws for a genuine adapter bug, which the caller treats as
   * `internal_error` regardless. */
  convert(
    request: ConversionRequest,
    onProgress?: (event: ConversionProgressEvent) => void,
  ): Promise<ConversionResult>
}
```

### 5.1 What this adapter explicitly does not own

Per PR #34's own stated boundary and this task's instructions: no authentication, no upload
session or token, no durable job queue, no retention policy, no permanent publish into the
workspace library. `ConversionRequest.sourcePath`/`scratchDir`/`outputDir` are always
caller-provided, already-staged paths; the adapter never resolves a URL, a token, or a
caller-supplied filename into a path itself, and never writes outside the two directories it is
given. `safeToReview` only gates this adapter's own review-ready status; an actual publish into
`.items`/`.artifacts` (OBJECTS.md's existing contract) remains an explicit, separate, human- or
policy-gated action in PR #34's own lifecycle, never automatic here.

### 5.2 How each converter maps onto this contract

| Converter | Invocation shape | Notes |
| --- | --- | --- |
| Blender | Fixed argv: `blender -b --factory-startup -Y --python-exit-code 1 <source> --python <fixed adapter script> -- <profile-resolved args>`, never a caller-supplied script path | The adapter script is the one artifact that must ship with the application, reviewed like any other code; it is not caller-suppliable |
| acadrust | In-process library call (it is a Rust crate; if the application's own server is not Rust, a thin fixed-argv CLI wrapper exposing exactly `inspect`/`convert`, never a general `dwg2glb <arbitrary args>` passthrough) | `export_document` for `balanced`/`lightweight`, `export_document_by_entity` + `assemble_glb` for any profile where hierarchy is requested via `customParameters` (not yet a named field above; add one before shipping hierarchy-aware DWG conversion, flagged as a follow-up, not assumed covered by this contract draft) |
| OCCT | Fixed argv to the pinned `occt_convert` binary (`env/occt_convert.cpp`'s shape): `occt_convert convert <in.step> <out.glb|out.stl> <linear-mm> <angular-deg>`, both numbers resolved from the profile, never passed through from a caller's raw string | |
| OpenCADStudio | Fixed argv: `OpenCADStudio --each <fixed script naming STEPOUT $OUTPUT> <source>`, then hand off to the OCCT adapter for the STEP→GLB step | Only reached when `inspect` reports acadrust cannot convert the input (e.g. the `SURFACE`/`MESH` case, FOLLOWUP.md §1.4) |
| glTF-Transform | In-process (it is already a Node/JS library) calls to `quantize()`/`dedup()`/`draco()`, parameterized from the resolved profile, never a shelled-out CLI with caller-assembled flags | |

### 5.3 Isolation requirements (unchanged from PR #34's own stated requirements, restated for this adapter)

No network, no credentials, no project-data mounts, no Docker socket, dropped capabilities,
nonroot, read-only root filesystem except the job's own scratch/output directories, CPU/memory/pid
count/wall-time limits enforced by the caller's container runtime (not merely requested by the
adapter) — the same discipline this research's own `env/measure.c` and every Dockerfile in
`benchmarks/model-import/followup/env/` already applied to every experiment. A subprocess alone is
not a sandbox, per PR #34's own document; this contract assumes the same container-level isolation
PR #34 already specifies, and adds nothing weaker.

## 6. Implementation sequence

1. **Adapter skeleton + OCCT + glTF-Transform** (lowest license/build risk, fastest to ship):
   implement `ConverterAdapter` for STEP input and delivery-variant optimization only. Acceptance:
   §7.1–§7.3, §7.6 below.
2. **acadrust adapter**: direct DWG/DXF conversion, `inspect` wired to the coverage-ledger method
   (FOLLOWUP.md §8.2). Acceptance: §7.4, §7.5, §7.7.
3. **Blender adapter**: headless export with the unit-scale fix and external-dependency reporting
   (linked libraries, missing textures, hidden-object disclosure). Acceptance: §7.8–§7.10.
4. **OpenCADStudio fallback path**: wired behind `inspect`'s own capability detection, only invoked
   when acadrust reports `unsupported_format` or a specific entity-coverage failure for an
   otherwise-valid DWG. Acceptance: §7.11. Budget the 105-minute build cost into whichever CI image
   first needs it.
5. **Hierarchy-aware DWG conversion** (acadrust's `export_document_by_entity` path): add the named
   profile field this draft deliberately left as a follow-up (§5.2); acceptance test against the
   `nested-blocks.dxf` fixture and the real 57-solid `ATMOS-DC22S.dwg` fixture, both already in
   this research's committed fixtures.
6. **KTX2/meshopt delivery variants**: blocked until the storage-schema gaps in §3 are closed;
   track as a separate, explicit follow-up, not part of this sequence's critical path.

## 7. Acceptance tests

Each test names the fixture already committed under
`benchmarks/model-import/followup/fixtures/` or `.../results/` and the measured result this
research established, so "pass" has a concrete, pre-known number to check against, not a vague
"looks right."

1. `box-400x300x200.step` through the OCCT adapter at the `balanced` profile: output triangles =
   12, max deviation = 0.0000 mm, `safeToReview = true`.
2. `sphere-r150.step` at `preserve-detail`: max deviation ≤ 0.02 mm (measured: 0.013 mm at OCCT's
   matching "fine" tier). At `lightweight-mobile`: max deviation ≤ 3 mm and **disclosed** in the
   report even though it exceeds `balanced`'s own tighter budget.
3. A GLB from step 1 run through `quantize`+`dedup`+`draco`: Khronos-validator errors = 0 (already
   true for every variant tried, FOLLOWUP.md §4.1); `safeToReview` unaffected.
4. `2000/TS1.dwg` through the acadrust adapter: 12 triangles, max deviation 0.0000 mm (matching
   §1.3's measured result exactly).
5. `2007/ATMOS-DC22S.dwg` through the acadrust adapter at `balanced`: resolved tessellation
   tolerance must not be the converter's own un-set default — assert the adapter always passes an
   explicit tolerance (never omits it), since the one measured case of doing so cost 22.7 s and a
   32 MB, over-cap output (§1.6). With an explicit 0.1 mm tolerance: ≤10 s wall time, output ≤3 MB.
6. Upload-limit probe fixtures (`make_probe_glbs.mjs boundary`, already committed): `inspect` must
   report `source_hash_mismatch` for a tampered file, `unsupported_format` for `bad-magic.glb`, and
   must never report `converted` for `accessor-count-4M-tiny-buffer.glb` or
   `broken-accessor-view.glb` even though today's storage validator would (FOLLOWUP.md §3.2) — the
   adapter's own `output_validation_failed` must be a strictly stronger check than
   `isEmbeddedItemGlb`, not a passthrough of it.
7. Entity-coverage ledger: convert `example_2000.dwg`; assert every `CoverageEntry` is
   `in-output`, `warned`, or `expected-non-visual` — **none** `unaccounted` (the measured baseline
   from FOLLOWUP.md §8.2).
8. `textured-modifier.blend` through the Blender adapter: 188 triangles (bevel evaluated), one
   embedded image, `coverage` shows the modifier applied, not silently skipped.
9. `linked-main.blend` run with its library file absent: `status = review_required`, an
   `ExternalDependency` entry with `resolved: false`, never a silent `converted` with a smaller
   scene than authored.
10. `visibility.blend`-equivalent fixture: assert the report discloses hidden-object inclusion
    explicitly (a named warning), matching the measured default behavior (FOLLOWUP.md §8.4) —
    this is disclosure, not a behavior change; the adapter does not filter hidden objects unless a
    future profile field explicitly asks it to.
11. A DWG the acadrust adapter reports `unsupported_format` or an uncovered-entity failure for
    (the `2004/Surface.dwg` case, §1.4) falls through to the OpenCADStudio adapter and produces a
    non-empty STEP; if OpenCADStudio also cannot open it, the failure is `converter_crashed` with
    the exact reproduced message from FOLLOWUP.md §1.4, never a bare "conversion failed."
12. Cancellation: start a conversion of the 1M-triangle dense-mesh fixture at `preserve-detail`,
    abort the signal mid-run, assert the subprocess tree is gone (no orphaned Blender/OCCT process)
    within a bounded grace period and `status = cancelled`.

Mobile/real-device acceptance is explicitly **not** included above; no test in this list may be
satisfied by a headless-browser measurement standing in for one, per instructions.
