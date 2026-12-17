# acadrust tools

One Rust crate (package `acadrust-import`), two programs, both on acadrust 0.6.9 (MPL-2.0) at the
revision `Cargo.lock` pins:

- `acadrust-import` converts one DWG or DXF drawing with 3D faces to one GLB inside the model
  import worker (route `acadrust`). The worker image builds it and nothing else; see
  [the worker README](../../../packages/mcp/src/imports/worker/README.md).
- `acadrust-extract` runs on an agent's own machine. It reads a 2D drawing (walls, doors, room
  labels as lines, arcs, blocks and text) and prints it as JSON in metres, so the agent can model
  the building with the MCP scene tools. When an import ends because a drawing has no 3D faces,
  `get_import_job` points here.

## Install acadrust-extract

```bash
cargo install --locked --git https://github.com/faiz-muttaqin/spatial-studio --rev <commit> --bin acadrust-extract acadrust-import
```

- `<commit>` is a full commit hash of this repository that has `src/extract.rs`. Pin one: the MCP
  server's guidance gives the commit it was tested with.
- It needs Rust (tested with 1.100.1, the version the worker image pins) and access to GitHub and
  crates.io. Cargo fetches this repository, acadrust and the crates `Cargo.lock` names; `--locked`
  keeps them at those versions. In a clean Linux container with two build jobs, the install took
  141 s and left 375 MB in Cargo's git cache. The program itself opens no connection.
- `acadrust-import` is the package name; `--bin acadrust-extract` installs only the extractor.

## Use

Read the summary first: a real plan has 100,000 lines or more, and the summary says which layers
hold the walls, doors, windows and room labels.

```bash
acadrust-extract plan.dwg --summary > summary.json
acadrust-extract plan.dwg --layers A-WALL,A-DOOR,A-GLAZ,A-AREA-IDEN > plan.json
```

| Option | Meaning |
|---|---|
| `--summary` | Units, extents, layers with their entity counts by kind, blocks with their insert counts, layouts. |
| `--layers A,B` | The entities of these layers (names match without regard to case). |
| `--bbox x0,y0,x1,y1` | Only entities whose extents meet this box, in metres in the drawing's frame. Alone, it takes every layer. |
| `--explode` | Replace each insert with its block's geometry in the drawing's frame, nested blocks too. Layer-0 contents take the insert's layer. An insert on a named layer comes whole; inside other inserts, only contents on a named layer. |
| `--layout <name>` | One paper-space layout instead of model space. |
| `--units mm\|cm\|m\|in\|ft` | The drawing's unit, when its header is wrong or says none. |
| `--max-bytes <n>` | The largest answer to print (default 16 MiB). |

It writes only to stdout and stderr. The same drawing and arguments print the same bytes.

## Output

Compact JSON. Lengths and points are in metres, `[x, y]` in the drawing's own frame (x to the
right, y up the sheet; z is dropped). Angles are degrees, counter-clockwise from +x; an arc runs
counter-clockwise from `start` to `end`. Values are rounded to a micrometre and a millionth of a
degree.

Every answer has `extract` (the format, 1), `tool`, `drawing` (format, version, what acadrust
recovered or skipped), `units` (`insunits`, `name`, `metresPerUnit`, and `evidence`:
`file-header`, `override` or `assumed`, which means millimetres for a drawing that states no unit)
and `space` (`Model` or the layout).

The summary adds `extents`, `entities`, `layers` (each with `entities`, `kinds` by DXF type,
`extents`, and `off` or `frozen` when so), `blocks` (each with `inserts` in this space,
`nestedInserts` inside other blocks, `entities`, `layers`, and `dynamicBlock`, the block a dynamic
block's anonymous `*U` copy shows) and `layouts` (each with `entities` and `viewports`). Text
counts in the extents by its position.

An extraction adds `layers` (`null` for every layer), `bbox`, `explode`, `count`, `entities` and
`omitted`. Each entity has `type`, `layer` and `handle` (exploded geometry has `insert`, the handle
of the insert it came from, instead):

| `type` | Fields |
|---|---|
| `line` | `from`, `to` |
| `polyline` | `closed`, `points`; `arcs` for bulged segments: `segment` (from point `segment` to the next), `centre`, `radius`, `start`, `end` |
| `arc` | `centre`, `radius`, `start`, `end` |
| `circle` | `centre`, `radius` |
| `ellipse` | `centre`, `majorAxis` (a vector), `ratio`, `start`, `end` (parameters, degrees), `mirrored` |
| `point` | `at` |
| `text`, `mtext` | `text` (formatting removed; lines joined with `\n`), `position`, `height`, `rotation`; `alignment` for aligned text |
| `insert` | `block`, `position`, `rotation`, `scale` (`[x, y]`, negative when mirrored); `attributes` (`tag`, `text`, `position`, `height`, `rotation`, `hidden`); `array` for a MINSERT |
| `attribute` | an exploded insert's attribute: `tag`, `text`, `position`, `height`, `rotation` |
| `dimension` | `kind`, `measurement` (metres, degrees for `angular`), `points`, `textPosition`; `text` when the drawing prints something else |

`omitted` counts, per layer and DXF type, what is on a named layer and not in `entities`: kinds
this tool does not write (hatches, splines, leaders, multilines, tables, images, 3D entities), and
entities whose plane is tilted from the plan (`not parallel to the plan`).

## Exit status

| Status | Meaning |
|---|---|
| 0 | Printed. |
| 1 | acadrust panicked, or stdout could not be written. |
| 2 | The command line is wrong (the usage follows the message). |
| 3 | The answer would be larger than `--max-bytes`; nothing was printed. Name fewer layers, add `--bbox`, or raise the cap. |
| 4 | The drawing could not be opened or read (truncated, not a drawing, a version acadrust does not read). |
| 5 | No layer or layout has that name; `--summary` lists them. |

## Limits

- External references are not read: their inserts are listed, with `externalReference` in the
  summary, and explode to nothing.
- `--bbox` selects by extents, so a long wall that passes the box is in.
- acadrust's reading of real AutoCAD files is what this tool can see. The fixtures here were made
  for this repository (`fixtures/README.txt`); none is an AutoCAD-made drawing.

## Tests

```bash
cargo test --release --locked
```

`tests/extract.rs` runs the built `acadrust-extract` on the fixtures. The `acadrust tools`
workflow runs it on each pull request that changes this folder.
