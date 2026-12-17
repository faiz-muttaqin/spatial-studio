import type { ImportJobView } from './upload/store'

/**
 * A 2D drawing: lines, arcs, blocks and text, no 3D faces. The acadrust route makes no model from
 * one; the worker ends the job `failed`, `converter_output_invalid`, with acadrust-import's
 * sentence as the detail. The agent then models the building from the plan on its own machine,
 * with acadrust-extract (`tools/import-worker/acadrust`), and the scene tools. get_import_job and
 * the editor's `GET /api/imports/<job>` answer the same `next`.
 */

/** The commit of this repository whose acadrust-extract the guidance was tested with. */
export const ACADRUST_EXTRACT_COMMIT = 'b9a7d8b43cf345bcec5de06954bb68ee3cb3b905'

export const ACADRUST_EXTRACT_INSTALL = `cargo install --locked --git https://github.com/faiz-muttaqin/spatial-studio --rev ${ACADRUST_EXTRACT_COMMIT} --bin acadrust-extract acadrust-import`

/**
 * How acadrust-import's `no_geometry` outcome begins (`tools/import-worker/acadrust/src/main.rs`);
 * the adapter passes it on unchanged as the detail of `converter_output_invalid`.
 */
export const NO_3D_FACES_DETAIL = 'the drawing has no 3D faces this route writes'

const DRAWING = /\.(dwg|dxf)$/i

/** A failed import of a DWG or DXF that ended because the drawing is 2D. */
export function isFlatDrawing(job: Pick<ImportJobView, 'state' | 'error' | 'files'>): boolean {
  if (job.state !== 'failed' || job.error?.code !== 'converter_output_invalid') return false
  if (!job.error.detail?.startsWith(NO_3D_FACES_DETAIL)) return false
  return job.files.some((file) => file.role === 'primary' && DRAWING.test(file.path))
}

/** The workflow, as the tools' descriptions and the skill give it. */
export const FLAT_DRAWING_WORKFLOW = `Model a 2D DWG or DXF from its plan on the agent's machine, where the file is: (1) install the extractor (needs Rust): \`${ACADRUST_EXTRACT_INSTALL}\`; (2) run \`acadrust-extract <file> --summary\` for the units (with \`units.evidence\` \`assumed\`, ask the person and pass \`--units\`), the extents, the layers with their entity kinds, the blocks and the layouts; (3) pick the layers that hold the walls, doors, windows and room labels from their names, kinds and extents; (4) run \`acadrust-extract <file> --layers <those>\` (\`--explode\` for door and window blocks' geometry, \`--bbox\` for one part of a large plan) for their lines, polylines, arcs, inserts and text, in metres; (5) build it in a project with the scene tools, in metres: drawing point (x, y) is level point [x - x0, y0 - y] for an origin (x0, y0) near the plan, such as the extents' minimum; \`create_story_shell\` for each storey's outside walls, \`add_wall\` for the partitions (a wall drawn as two parallel lines is one wall on the line between them, as thick as the gap), \`add_door\` and \`add_window\` where the inserts sit on those walls, \`create_room\` to name the rooms the walls enclose from the labels, \`apply_patch\` for the rest; check with \`verify_scene\` and \`view_scene\`. Every option is in tools/import-worker/acadrust/README.md in the repository.`

export const FLAT_DRAWING_NEXT = `The drawing is 2D (lines, arcs, blocks and text, no 3D faces), so the server made no model from it, and importing it again will not. ${FLAT_DRAWING_WORKFLOW}`
