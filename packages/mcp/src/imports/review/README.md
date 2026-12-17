# Import review (phase 5): admission, previews and publication

What happens to an attempt's outputs before its job reaches `review_ready`. The supervisor calls
`reviewOutputs` once the converter's process tree has stopped and `result.json` and every output
have been checked against the disk (see [the worker README](../worker/README.md)). Conversion is
still disabled, so in this build only the test runner reaches this step.

## Admission (`admission.ts`)

Every model output (`master`, `delivery-desktop`, `delivery-mobile`) is read once, within the
production limit of 16 MiB, and checked with core's hardened GLB admission (`inspectEmbeddedGlb`):

- An attempt has exactly one master and at most one delivery file. The delivery file is the one
  publication would list; without one, the master is.
- Each file is checked against its tier's ceilings (converter contract §5.2), never more than
  16 MiB. The file publication would list must also pass the library's own budget
  (`ADMISSION_BUDGET`), so a master can keep its larger ceilings only beside a delivery file.
- A library item is sized from the model's bounds: each POSITION accessor's declared `min` and
  `max`, through the default scene's node transforms, as three computes them without `precise`.
  A model with no scene, a POSITION without bounds, or bounds that are flat in any axis is refused.

The first refused output fails the attempt with the contract's existing codes: a broken file is
`converter_output_invalid`, Draco, meshopt or KTX2 is `capability_unsupported`, and a file that
only exceeds a ceiling is `resource_budget_exceeded`. No output of a refused attempt is recorded.

## Previews (`preview.ts`, `scene-view.ts`)

Each admitted model is drawn to a 320 × 320 PNG by a `PreviewRenderer`, if the worker has one,
and stored as `previews/<model sha256>.png` in the attempt directory. A preview is bounded in time
(60 s by default, and the attempt's own cancel, lost lease or shutdown) and is never a reason to
fail the job: a missing renderer, a timeout, a cancel, a failure or an answer that is not a
320 × 320 PNG leaves it `missing`, with its reason.

`sceneViewPreviewRenderer` draws with the headless Chromium that `view_scene` uses
(`@spatial-studio/scene-view`): the model becomes one item on one floor, its bytes served to the
page from memory by their hash, so the page never sees the attempt directory. The page's memory is
bounded by what admission allows the model to decode and by the picture's size; the browser's own
memory belongs to its container. It is exported on its own subpath,
`@pascal-app/mcp/imports/review/scene-view`, so that nothing else pulls in the browser driver.

**Not wired yet.** The editor's worker starts without a renderer, so every preview is recorded
missing with `renderer_unavailable`, and an item is published with the library's generic picture.
Drawing previews needs a Chromium and the built scene page in the process that runs the worker,
which the editor's image does not have.

## The view (`view.ts`)

`importReview` is what `get_import_job` and `GET /api/imports/<job>` show as `review` once a job
reached review: the published item's id; per model its path, role, size, hash, whether
publication lists it, what admission measured, its bounds and its preview's state; and a summary
of the converter's report (`result.json`, read back against its recorded hash): its units, the
structure it kept, its coverage and its warnings, at most 50 entries a list and 300 characters a
text, with absolute paths masked. Never a path on disk. The models and the report are empty once
retention has released them.

## The record (`record.ts`)

`review.json`, written by the server once the converter has stopped, holds per model its path,
role, size, hash, whether publication lists it, what admission measured, its bounds and its
preview (ready, with its path and hash, or missing, with the reason). It is recorded with the
attempt (role `report`), and the previews with role `preview`, in the same transaction that moves
the job to `review_ready`.

The converter could write anywhere in its attempt directory until it stopped, so whatever is at
`review.json` or `previews/` is removed first, without following links, and the server's files are
created exclusively.

## Publication (`publish.ts`)

`publishImportJob(queue, library, jobId)` moves a job `review_ready → publishing → published` and
lists its model in the workspace library: the existing `.items` listings and `.artifacts`
immutable bytes beside the database (`WorkspaceItems`), never a directory of its own. The editor's
`POST /api/imports/<job>/publish` and MCP `publish_import_job` both call it and answer the same
refusals: `not_found`, `not_publishable` (with the state), `publish_in_progress` and
`publish_failed` (with the state the job went back to).

1. One guarded move claims the job. Of two callers one publishes and the other is told it is in
   progress; a cancel or an expiry that came first leaves nothing to publish, and once the job is
   `publishing`, neither can take it.
2. The files are read back and checked again: the review record against its recorded hash, the
   model it marks for publication against both recorded hashes and admitted again, its preview as
   the item's picture when it is ready, recorded and at most 256 KiB. The item is sized from the
   model's bounds, base centred, and named after the primary file. A file gone, changed or refused
   ends the job `failed`; a library that cannot be written (a full disk) puts it back in review.
3. The library writes the bytes under their hash, then the listing by an atomic rename. The item's
   id is a hash of the model's bytes and its listing, which the reviewed files fix, so writing it
   again rewrites the same entry: a retry never makes a second item.
4. A second guarded move records the job `published` with the item's id.

A crash leaves the job `publishing`; housekeeping returns it to `review_ready` after 30 minutes and
publishing again finishes it, onto the same entry. The tests kill a separate process at each step
and check that exactly one item results, holding the admitted bytes.

## Retention

Housekeeping already applies the lifecycle's retention once a job is published, cancelled or
expired: under the default `ephemeral` retention every file of the job goes (the source, the
attempts, the outputs and previews), `retain-source` keeps the source and `retain-all` everything,
and the rows stay as the compact record. Publication tidies the job at once rather than at the next
reconcile, with the same swap-proof deletes; a crash before that is caught by the next reconcile.
The published item lives in the library, outside the imports root, and nothing here removes it.
