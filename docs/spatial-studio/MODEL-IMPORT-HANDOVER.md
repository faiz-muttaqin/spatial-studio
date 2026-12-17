# Handover: model import work

Written 2026-12-17 so another session can continue without this one's context. Read this first, then
[MODEL-IMPORT-FIRST-IMPLEMENTATION.md](MODEL-IMPORT-FIRST-IMPLEMENTATION.md) and
[the converter contract](MODEL-IMPORT-CONVERTER-CONTRACT.md).

## Where everything is

Nothing has been merged or deployed. `main` and production are at `c494f832`.

| Branch | Head | PR | State |
| --- | --- | --- | --- |
| `research/model-import-evaluation` | `ae4500a8` + this document | [#33](https://github.com/faiz-muttaqin/spatial-studio/pull/33), open | Research, decision, contract v1.0. CI green at `ae4500a8` |
| `research/asset-import-lifecycle` | `9e1549a3` | [#34](https://github.com/faiz-muttaqin/spatial-studio/pull/34), draft | Lifecycle proposal and review. CI green at `9e1549a3` |
| `impl/import-isolation-gate` | `c0365f88` | **not opened** | Step 0: `tools/import-isolation-gate/` only. Pushed. Based on `a5d42492` |
| `impl/import-contract-admission` | `5d8dd585` | **not opened** | PR 1: contract schemas + stricter GLB admission. Pushed. Based on `ae4500a8` |

## Owner direction (2026-12-17)

- Native streaming `PUT` first. Reuse existing SQLite, filesystem, auth, MCP and asset library.
- Primary converters: Blender, acadrust, OCCT. Deferred: OpenCADStudio, tus, Draco, meshopt, KTX2.
- Stricter GLB admission approved for new uploads; saved assets must keep loading.
- Production byte limits unchanged for now.
- Converter execution stays disabled until isolation is demonstrated on the target runtime.
- No external service, extra database, Docker socket or application secrets in the converter worker.
- Small reviewable PRs. **Owner approval is required before any merge or deploy.** `main` auto-deploys
  within about five minutes of a merge, docs-only included.

## Done

- **Research and architecture review** of #33 and #34, including: one versioned converter contract,
  hard budgets, decoded accessor bytes defined from actual accessors (contract section 5.2.1), one
  Draco/meshopt/KTX2 rule (5.3), cross-job isolation requirement (9.1.3).
- **Isolation gate harness** (`c0365f88`), run on the production VM in disposable containers:
  - converter inside the application container: fails 11 of 13 probes that can run;
  - worker with one shared imports root and one uid: fails P4, P12, P13, P14 (other jobs reachable);
  - worker with a uid per attempt: passes all 13 that can run;
  - worker with a slot per job: passes all 13 that can run;
  - P11 (Blender scripting entry points) has not run: it needs the Blender image.
- **Contract schemas + GLB admission** (`5d8dd585`):
  - `@pascal-app/core/import-contract`; `inspectEmbeddedGlb()` in `packages/core/src/lib/workspace-glb.ts`.
  - On crafted files, the old validator accepted and the new one refuses: accessor larger than its
    view, accessor on a missing view, node cycle, node with two parents, unknown required extension,
    Draco, a 16,384 squared texture in ~1 KB, 200,000 nodes, 64 zero-filled morph targets.
  - On the 145 built-in catalog models: 47 accepted, **98 refused, every one of them only for Draco**.

## What has and has not been verified

| Check | Result |
| --- | --- |
| `packages/core` full test suite on `5d8dd585`'s tree | 7,989 pass, 3 skip, 0 fail |
| `packages/mcp` `bun test src/storage` | 46 pass, 0 fail (includes a new test that a saved Draco item still loads) |
| Biome on the changed files | clean |
| Isolation harness, final code | exit 0: both controls detected, both candidates pass |
| Whole-repo `bun run check`, `bun run check-types` | **not run** |
| Full `packages/mcp` suite, `apps/editor` tests, build, smoke | **not run** |
| CI on the two `impl/*` branches | **not run** (no PRs opened) |
| Upload through the browser UI with the new admission | **not tried** |

## Next steps, in order

1. On `impl/import-contract-admission`: run `bun run check`, `bun run check-types`, the full mcp suite
   and the editor tests; try an upload in the browser with one Draco and one non-Draco GLB.
   `apps/editor/lib/import-item.ts:79` throws "Expected a self-contained GLB" for every refusal, which
   will be a misleading message for a Draco file.
2. Correct two statements in `MODEL-IMPORT-FIRST-IMPLEMENTATION.md` that the implementation
   contradicts: there is no separate animation-channel ceiling (sampler accessors count toward
   decoded accessor bytes), and `workspace-items.test.ts` did change (its upload fixture was a Draco
   model; an E-003 test was added), so "no file outside `packages/core` changes" is not true.
3. Open the two implementation PRs, small and separate. Until #33 merges, base them on
   `research/model-import-evaluation` so the diffs show only their own work; after that, on `main`.
4. Refresh stale text on GitHub: #33's description cites CI on `a5d42492`; #33 comment `7790267015`
   says "11 probes" (now 14); #34 comment `7790267294` says to cache "never by output bytes", which the
   docs have since corrected (contract section 7.3).
5. Ask the owner for merge order and approval.
6. After that: choose uid-per-attempt or slot-per-worker (PR #34's call), build the worker and
   supervisor, **re-run the gate on the real worker image including P11**, and only then any adapter.
   Step 2 in the plan, native streaming `PUT`, does not depend on the worker.

## Known limits of what was built

- Admission counts stored triangles and primitives once per mesh, not once per node that instances it.
- The count, texture and decoded-byte ceilings are provisional; they live in
  `packages/core/src/import-contract/budgets.ts`.
- The harness proves layouts, not a product: no supervisor exists, and staging input, copying output
  out of a tmpfs and wiping a uid's tmpfs before reuse are untested.

## How to run things

```sh
# Git hooks call `bunx`, which this VM does not have. Give them a shim instead of using --no-verify.
mkdir -p /tmp/shim && printf '#!/bin/sh\nexec bun x "$@"\n' > /tmp/shim/bunx && chmod +x /tmp/shim/bunx
export PATH=/tmp/shim:$PWD/node_modules/.bin:$PATH

# Other packages import @pascal-app/core from its dist/. Rebuild it first or they test stale code.
(cd packages/core && bun run build && bun test --timeout 30000 src)
(cd packages/mcp && bun test src/storage)

# Isolation gate, about a minute, on impl/import-isolation-gate, as root
node tools/import-isolation-gate/gate.mjs --app-image spatial-studio-editor:c494f832
```

## Cautions

- `spatial-studio-editor-1` and `spatial-studio-mcp-1` are production. Do not restart or reconfigure
  them, and do not dump their `docker inspect` output unfiltered: their environment holds secrets.
- `/var/tmp/spatial-pr34-worktree` belongs to another agent. Use your own worktree for #34.
  `/root/.cache/mi5/pr34` is this session's worktree; it is clean and pushed and can be removed.
- `gh api -f body=@file` posts the literal text `@file`. Build JSON and use `--input`.
- `tools/` is outside Biome's configured paths, so CI does not lint the harness.

## Separate request received at the end of the session

The owner asked for the open-source repositories behind the reconstruction-engine experiments
(PRs #38, #44, #45) to be cloned under `/root/projects/` to study and, where they are CLI tools, to
use. A larger reconstruction benchmark brief was pasted with it; that benchmark has **not** been
started. Progress on the clones is recorded in `/root/projects/recon-experiments/README.md`.
