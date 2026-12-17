// Runs the editor's own publish-time GLB check on files. One JSON object per file.
//   bun docs/spatial-studio/benchmarks/model-import/followup/scripts/check_spatial_studio.ts <file.glb>...
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import {
  isEmbeddedItemGlb,
  MAX_ITEM_BYTES,
} from '../../../../../../packages/core/src/lib/workspace-glb'

for (const file of process.argv.slice(2)) {
  const bytes = new Uint8Array(readFileSync(file))
  console.log(
    JSON.stringify({
      file: basename(file),
      bytes: bytes.byteLength,
      within_cap: bytes.byteLength <= MAX_ITEM_BYTES,
      accepted: isEmbeddedItemGlb(bytes),
    }),
  )
}
