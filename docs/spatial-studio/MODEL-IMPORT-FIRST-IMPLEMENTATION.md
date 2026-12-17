# Model import: scope of the first implementation PR

Status: scope proposal, 2026-12-17. It closes the research phase of PR #33 and PR #34 by saying
what to build first and what to refuse to build yet. **Nothing here is implemented, approved or
deployed**, and each step needs the owner's go-ahead. The decision is in
[MODEL-IMPORT-CONVERTER-DECISION.md](MODEL-IMPORT-CONVERTER-DECISION.md), the types and budgets in
[MODEL-IMPORT-CONVERTER-CONTRACT.md](MODEL-IMPORT-CONVERTER-CONTRACT.md), and the lifecycle in
PR #34's [independent review](https://github.com/faiz-muttaqin/spatial-studio/pull/34).

## Order of work

| Step | What | Why this order |
| --- | --- | --- |
| **0. Isolation gate** (tooling and a recorded result, no product code) | A probe harness that runs the 11 probes in contract §9.2 from inside a disposable container started with the production service's exact security options, on this VM, and records pass or fail | It decides variant A (same container) or B (restricted worker container), which changes PR #34's queue design. Nothing that runs an untrusted converter may be written before it. It touches no running service |
| **1. Admission and contract** (this document) | Contract schemas plus a hardened, tested GLB admission check | Needs no converter and no isolation, fixes measured defects that exist today, and is what every later converter output must pass |
| 2. Streaming data plane | PR #34's phase B: native `PUT`, scoped capabilities, early auth, proxy exclusion | Gated by PR #34's streaming gate; native streaming first, tus deferred |
| 3+. Queue, adapters, review and publish | As in the decision's §5 | Gated by step 0 |

Why not start with a converter: the gate is unproven, three of the four routes are untrusted-input
parsers, and a converter without enforced isolation is exactly what both reviews say not to ship.

## PR 1: admission and contract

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
   `isEmbeddedItemGlb(bytes): boolean` as the public wrapper, using the desktop-delivery budget, and
   add `inspectEmbeddedGlb(bytes, budget): { ok: boolean; issues: ... }` that returns *why*. It
   closes the defects reproduced in FOLLOWUP §3.2:
   - dereference every accessor's `bufferView`, and require `byteOffset + count × elementSize`
     (respecting `byteStride`) to lie inside that view and the buffer;
   - require the node graph to be a forest: no cycle, no node with two parents;
   - reject any `extensionsRequired` entry not on an explicit allow-list (`KHR_mesh_quantization`
     only, in v1);
   - bound nodes, primitives, materials, triangles, accessor counts, total accessor bytes and
     animation channels from the contract's budget;
   - read image dimensions from the PNG, JPEG or WebP **header only** (no decoding), bound each side
     and the total pixels, and compute the decoded-texture estimate;
   - keep the single-buffer and `mimeType` rules exactly as they are, so Draco and quantized files
     keep being accepted and meshopt and KTX2 files keep being rejected until their own PR.
3. **Tests that do not exist today.** There is currently no unit test of the validator. Add
   `workspace-glb.test.ts` built from a small in-test GLB writer (the builder logic of
   `followup/scripts/make_probe_glbs.mjs`), one case per measured finding: sizes of exactly 16 MiB
   and ±4 bytes; truncated; bad magic; wrong declared length; external URI; view out of range;
   accessor count above 4 M; **accessor larger than its view; accessor pointing at a missing view;
   node cycle; unknown required extension; a 16,384² texture in a ~1 MB file; 200,000 nodes**; Draco
   accepted; meshopt and KTX2 rejected. Plus a corpus check that every GLB the research produced
   and the three CC0 Khronos samples keep the verdict they had, except the cases intentionally
   newly rejected.
4. **Contract tests**: manifest canonicalisation and hash stability, rejection of `..`, absolute,
   NUL, non-NFC and case-colliding paths, budget arithmetic (decoded bytes), and failure-code
   exhaustiveness.

### Explicitly out of scope

No converter, worker, queue, upload route, capability token, MCP tool, UI, migration, Docker or
Compose change, viewer decoder change, deployment change, or **limit change**. The 16 MiB cap and
the 17 MB proxy setting stay. No new dependency.

### Compatibility (E-003)

`WorkspaceItems.read` and `list` parse only the `.items` sidecar, never the model bytes
(`packages/mcp/src/storage/workspace-items.ts`), so an already-saved item whose model would now be
rejected still lists, places and renders. A test pins that. Only `save` and the browser's
`prepareItem` apply the check, to *new* files.

### Behaviour that does change, and needs owner approval

Tightening admission rejects files that are accepted today: a GLB with an accessor larger than its
view, a node cycle, an unknown required extension, or a texture above the budget's side or pixel
limit (a 16,384² texture currently passes and crashed a headless browser). Some legitimate but
unusual files could be caught by the texture or node ceilings. The PR description must list the
new rejections, and the corpus check above is the evidence they are intended.

### Acceptance

- `bun run check`, `bun run check-types` and the new tests pass; the existing
  `workspace-items.test.ts` passes unchanged.
- Every new rejection corresponds to a named finding, with its fixture.
- No file outside `packages/core` changes except the single export line and test fixtures.
- CI green on the PR; the diff is small enough to review in one sitting (estimate: under 1,000
  lines including tests).
- Rollback is a plain revert: there is no data change.

### Risks

| Risk | Mitigation |
| --- | --- |
| A real exporter's output trips a new rule | The corpus check; budgets live in one table and are adjustable; the wrapper keeps the old boolean signature |
| Header-only image parsing mishandles a format variant | Unknown or unparseable image headers fail closed with a named issue, never pass |
| A stricter check lulls reviewers into trusting it | The PR text states that it is not isolation and not a fidelity check; the contract's `eligibleForPublication` is not publication |

## Decisions needed from the owner

1. Approve tightening admission (above), or restrict step 1 to the contract schemas and defer it.
2. Run step 0 now, on this VM, in a disposable container (it never touches the running service).
3. Whether to keep OpenCADStudio as an alternate at all, given 105 minutes of build and a 365 MiB GPL
   binary against no measured correctness advantage.
4. Merge order and timing of PR #33 and PR #34: `main` deploys itself within about five minutes of a
   merge (see below).

## What merging the two research PRs does to production

Both PRs add documentation, research scripts, raw results and small images. PR #33 also carries the
earlier Blender comparison prototype (`tools/model-import/`) and one added script entry in the root
`package.json`; neither is reachable from the application. Nevertheless the deployment polls `main`
and rebuilds and redeploys on any new commit (DEPLOYMENT.md), so each merge causes one rebuild and
health-checked redeploy of an unchanged application. That is a routine cost of merging anything to
this repository, not a risk specific to these PRs, but it should be chosen, not stumbled into.
