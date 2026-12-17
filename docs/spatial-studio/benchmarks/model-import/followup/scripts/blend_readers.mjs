// Try @arcue/blend 0.1.0 (parse only) on every mounted fixture. One JSON object per file.
//   node blend_readers.mjs <extracted package dir> <dir with .blend files>...
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const [pkg, ...dirs] = process.argv.slice(2)
const { readBlend } = await import(pathToFileURL(path.join(pkg, 'dist/src/index.js')))
for (const dir of dirs)
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.blend')).sort()) {
    const bytes = fs.readFileSync(path.join(dir, name))
    const out = { tool: '@arcue/blend 0.1.0', file: name }
    try {
      const scene = await readBlend(new Uint8Array(bytes))
      Object.assign(out, {
        ok: true,
        meshes: scene.meshes?.length,
        materials: scene.materials?.length,
        images: scene.images?.length,
        warnings: (scene.warnings ?? []).map((w) => (typeof w === 'string' ? w : (w.code ?? w.message))),
      })
    } catch (error) {
      Object.assign(out, { ok: false, error: String(error.code ?? error.message ?? error).slice(0, 200) })
    }
    console.log(JSON.stringify(out))
  }
