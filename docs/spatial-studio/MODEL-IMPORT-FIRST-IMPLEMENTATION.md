# Model import: scope of the first implementation PRs

Status: owner direction received 2026-12-17. Step 0 is PR #36 (harness review findings being fixed;
the recorded result predates them). Step 1 meets its acceptance below, including the loader
allocation gate, in its own PR. On 2026-12-17 the owner moved the work to implementation in small
PRs, each with an independent review and green CI before merging. The decision is in [MODEL-IMPORT-CONVERTER-DECISION.md](MODEL-IMPORT-CONVERTER-DECISION.md),
the types and budgets in [MODEL-IMPORT-CONVERTER-CONTRACT.md](MODEL-IMPORT-CONVERTER-CONTRACT.md), and
the lifecycle in PR #34's [independent review](https://github.com/faiz-muttaqin/spatial-studio/pull/34).

## Owner direction (2026-12-17)

- Native streaming `PUT` is the initial upload mechanism. tus is deferred.
- Reuse the existing SQLite database, filesystem, authentication, MCP and asset library.
- Blender, acadrust and OCCT are the primary converters. OpenCADStudio, Draco, meshopt and KTX2 are
  deferred.
- Stricter GLB admission is approved for **new** uploads; existing saved assets are preserved.
- Current production byte limits stay unchanged.
- Prioritise the isolation-gate harness and the contract and GLB validator; they may proceed in parallel.
- Keep all converter execution disabled until isolation is demonstrated on the target runtime.
- No external service, extra database, Docker socket access or application secret in the converter worker.

## Order of work

| Step | What | Status |
| --- | --- | --- |
| **0. Isolation gate harness** (tooling and a recorded result, no product code) | `tools/import-isolation-gate/`: fourteen probes run from inside disposable containers that carry the production service's security options, two negative controls that must fail and two candidate layouts | Merged (PR #36) after its review fixes; three runs of the fixed harness on the production VM gave identical verdicts: layouts that separate jobs pass every probe that can run; P11 not run |
| **1. Contract and admission** (this document) | Contract schemas plus a hardened, tested GLB admission check | Meets the acceptance below, including the loader allocation gate |
| 2. Streaming data plane | PR #34's phase B: native `PUT`, scoped capabilities, early auth, proxy exclusion | Gated by PR #34's streaming gate |
| 3+. Worker, queue, adapters, review and publish | As in the decision's §5 | **Gated by the isolation gate being passed again on the real worker image, with P11** |

Why not start with a converter: the gate is not complete (no supervisor, no worker image, P11 unrun),
three of the four routes are untrusted-input parsers, and a converter without enforced isolation is
exactly what both reviews say not to ship. **No code in steps 0 or 1 executes a converter**, and none
may until the gate passes on the target runtime.

## Step 0: the isolation gate (done, with limits)

Result and scope are in the harness README. In one paragraph: on this VM (kernel 7.0.0-44, Docker
29.10.1, cgroup v2, runc), the application container with nothing added fails 11 of the 13 probes that
can run; a restricted worker with **one shared imports root and one uid fails the cross-job probes**
(files, processes, residue), so that layout is rejected; a worker that gives every attempt its own uid
(supervisor holding only `SETUID`/`SETGID`) and one that mounts only its own slot both pass everything
that can run, in three identical runs. That answers requirement 1 below for the layouts, **not** for the
product: the supervisor, the worker image, P11 and the staging and copy-out mechanics do not exist, so
the gate must be repeated against them.

## PR 1: contract and admission

**Goal, in one sentence:** define and enforce what a model must satisfy to enter the library, and give
converters a typed contract to produce against, without adding an endpoint, a converter, a
dependency or a migration.

### In scope

1. **Contract schemas** in `packages/core/src/import-contract/`, exported as
   `@pascal-app/core/import-contract` (the same shape as the existing `./capture` subpath): zod
   schemas and inferred types for the manifest, request, result, report, profiles, budgets and
   failure codes in the contract; `CONVERTER_CONTRACT_VERSION`; a manifest-hash helper that
   produces the RFC 8785 canonical form. The manifest holds only strings and integers, so a small
   sorted-key serialiser is enough and **no new dependency** is added. Pure logic, no Three.js
   (E-001).
2. **A budget-aware admission function** in `packages/core/src/lib/workspace-glb.ts`. Keep
   `isEmbeddedItemGlb(bytes): boolean` as the public wrapper, using one admission budget (the
   contract's desktop-delivery numbers, in one table), and add
   `inspectEmbeddedGlb(bytes, budget): { ok: boolean; issues: ... }` that returns *why*. It closes the
   defects reproduced in FOLLOWUP §3.2:
   - dereference every accessor's `bufferView` (and `sparse` indices and values), and require
     `byteOffset + (count − 1) × stride + elementSize` to lie inside that view and the buffer;
   - require the node graph to be a forest: no cycle, no node with two parents;
   - reject any `extensionsRequired` entry not on an explicit allow-list (`KHR_mesh_quantization`
     only, in v1);
   - **Draco, meshopt and KTX2 (one rule, contract §5.3):** reject `KHR_draco_mesh_compression`,
     `EXT_meshopt_compression` and `KHR_texture_basisu` wherever they appear (`extensionsUsed`,
     `extensionsRequired`, a primitive's or texture's `extensions`) with `draco_not_supported`,
     `meshopt_not_supported`, `ktx2_not_supported`. This tightens MCP `save`, which accepts Draco
     today; the browser upload already cannot preview it;
   - **compute decoded accessor bytes exactly as contract §5.2.1 defines them:** every distinct accessor
     used by a primitive attribute (including extra `TEXCOORD_n`/`COLOR_n`, `TANGENT`, `JOINTS_n`,
     `WEIGHTS_n`, custom attributes), indices, **every morph-target attribute**, skin inverse-bind
     matrices and animation samplers, at its stored width, sparse as dense, shared accessors once;
   - bound nodes, primitives, materials, triangles (by primitive `mode`), accessor counts, decoded
     accessor bytes and animation channels from the budget;
   - read image dimensions from the PNG, JPEG or WebP **header only** (no decoding), bound each side
     and the total pixels, and compute decoded texture bytes; an unparseable header fails closed;
   - keep the single-buffer and `mimeType` rules exactly as they are, and the **byte limits
     unchanged** (`MAX_ITEM_BYTES` stays 16 MiB; the 17 MB proxy setting stays).
3. **Tests that do not exist today.** There is currently no unit test of the validator. Add
   `workspace-glb.test.ts` built from a small in-test GLB writer (the builder logic of
   `followup/scripts/make_probe_glbs.mjs`), one case per measured finding: sizes of exactly 16 MiB
   and ±4 bytes; truncated; bad magic; wrong declared length; external URI; view out of range;
   accessor count above 4 M; accessor larger than its view; accessor pointing at a missing view;
   node cycle; unknown required extension; a 16,384² texture in a ~1 MB file; 200,000 nodes; and new
   ones for the owner's requirements: **Draco rejected** in each position; meshopt and KTX2 rejected;
   **decoded accessor bytes** for a plain mesh, a mesh with extra attributes, a skinned mesh, a mesh
   with morph targets, a sparse accessor and a shared accessor, each checked against a hand-computed
   figure and against the ceiling. Plus a corpus check that every GLB the research produced and the
   three CC0 Khronos samples keep the verdict they had, except the cases intentionally newly
   rejected.
4. **Contract tests**: manifest canonicalisation and hash stability, rejection of `..`, absolute,
   NUL, non-NFC and case-colliding paths, budget arithmetic, and failure-code exhaustiveness.

### Explicitly out of scope

No converter, supervisor, worker, queue, upload route, capability token, MCP tool, UI, migration,
Docker or Compose change, viewer decoder change, deployment change, or **limit change**. The 16 MiB
cap and the 17 MB proxy setting stay. No new dependency.

### Compatibility (E-003)

`WorkspaceItems.read` and `list` parse only the `.items` sidecar, never the model bytes
(`packages/mcp/src/storage/workspace-items.ts`), so an already-saved item whose model would now be
rejected still lists, places and renders, including a saved Draco item that the viewer decodes. A
test pins that. Only `save` and the browser's `prepareItem` apply the check, to *new* files.

### Behaviour that changes (approved 2026-12-17)

Tightening admission rejects files that are accepted today: a GLB with an accessor larger than its
view, a node cycle, an unknown required extension, a Draco-compressed GLB through MCP `save`, or a
file above a count, texture or decoded-accessor ceiling (a 16,384² texture currently passes and
crashed a headless browser). Some legitimate but unusual files could be caught by the ceilings; they
are provisional and live in one table. The PR description lists each new rejection, with its fixture
and the corpus check as evidence that it is intended.

### Acceptance

- `bun run check`, `bun run check-types` and the new tests pass; the existing
  `workspace-items.test.ts` passes. (Implemented with one change: its upload fixture became a
  non-Draco catalog model, because Draco is now refused for new files.)
- Every new rejection corresponds to a named finding, with its fixture.
- Decoded accessor bytes are computed from accessor and attribute sizes as contract §5.2.1 says, and
  a test with morph targets, skinning and additional attributes fails against the old per-vertex
  estimate.
- **Loader allocation gate:** the declared-accessor metric is not an upper bound on runtime arrays.
  Bound animation channel count and account for normalized outputs expanded to `Float32Array`,
  including repeated channels referencing one accessor. Add actual-loader tests for the 8-byte
  normalized rotation output producing a 32-byte array, repeated channels, sparse and interleaved
  data, and budget boundary/overflow cases; see contract §5.2.1. **Met:** two ceilings were added,
  animation channels (twice the node ceiling) and loader array bytes (the decoded-accessor ceilings,
  applied to the larger figure). `workspace-glb.loader.test.ts` loads nine cases with Three.js
  0.187.0's `GLTFLoader` and checks the figure is never below what the result holds; the declared
  figure alone fails seven of them. Meeting the gate found a larger gap than the animation one: the
  loader copies every `bufferView` whole, so one-element accessors over shared large views load to
  thousands of times their declared size. The built-in catalog (145 models) peaks at 1.58 MiB on the
  new figure against 64 MiB, and the loader gate changes no catalog verdict. (98 of the 145 are
  Draco-compressed, so they would be refused as new uploads; the shipped catalog is not re-validated.)
  The PR's independent review then found four files that passed while the loader built far more
  (extensions and keys the schema does not model, and scenes), and a second review found the same
  class in the objects built from JSON (instance clones, track fan-out, cameras); contract §5.2.1
  lists the rules added for both.
- Draco, meshopt and KTX2 are rejected for new files in every position and accepted nowhere; a saved
  Draco item still reads.
- No file outside `packages/core` changes except the single export line, test fixtures and these
  documents.
- CI green on the PR; the diff is small enough to review in one sitting.
- Rollback is a plain revert: there is no data change.

### Risks

| Risk | Mitigation |
| --- | --- |
| A real exporter's output trips a new rule | The corpus check; budgets live in one table and are adjustable; the wrapper keeps the old boolean signature |
| Header-only image parsing mishandles a format variant | Unknown or unparseable image headers fail closed with a named issue, never pass |
| A stricter check lulls reviewers into trusting it | The PR text states that it is not isolation and not a fidelity check; the contract's `eligibleForPublication` is not publication |
| The provisional desktop ceilings reject a valid file | They are provisional and in one table; the corpus check names what changes; raising one needs a measurement, as the contract says |

## Requirements the owner set, and where each is answered

| # | Requirement | Where it stands |
| --- | --- | --- |
| 1 | An untrusted converter cannot access another job's files, including in a worker container with a shared imports root | Harness probes P12 to P14. One shared root with one uid **fails**; per-attempt uid on the shared root and slot-per-worker **pass**. Re-run on the real worker image before any conversion (contract §9.1.3) |
| 2 | Draco admission is consistent with contract v1.0 | One rule for output and new uploads (§5.3); implemented and tested in PR 1; saved items unaffected |
| 3 | Decoded budgets from actual accessor and attribute sizes, including morph targets, skinning and extra attributes | Contract §5.2.1; implemented and tested in PR 1 |
| 4 | Converter execution disabled until isolation is demonstrated on the target runtime | Nothing in steps 0 or 1 executes a converter; step 3+ is gated on a repeated gate with P11 |
| 5 | No external service, extra database, Docker socket or application secret in the converter worker | Both candidate layouts have none; P2, P3 and P5 assert it from inside; the supervisor's lease lives application-side and talks through files |

## Decisions still needed from the owner

1. Merge order and timing of PR #33, PR #34 and the two implementation PRs: `main` deploys itself within
   about five minutes of a merge (see below).
2. Which separating layout PR #34 builds (per-attempt uid on a shared root, or slot per worker); the
   harness measured both, and the choice changes how PR #34 stages and cleans up. **Decided
   2026-12-17: slot per worker** (built in #59: `Dockerfile.import-worker` and the slot runner).
3. Whether to run the gate against the real worker image once it exists (it must, before conversion).
   **Decided 2026-12-17: yes, on the production VM, with the real worker image**
   (`gate.mjs --import-worker-image`).

## What merging does to production

The research PRs add documentation, research scripts, raw results and small images; PR #33 also carries
the earlier Blender comparison prototype (`tools/model-import/`) and one added script entry in the root
`package.json`. The harness PR adds only `tools/import-isolation-gate/`. The contract and admission PR
changes `packages/core` and is the only one that alters behaviour of the running application: new
uploads that fail the stricter check are rejected. The deployment polls `main` and rebuilds and
redeploys on any new commit (DEPLOYMENT.md), so each merge causes one rebuild and health-checked
redeploy; that is a routine cost of merging anything to this repository, but it should be chosen, not
stumbled into.
