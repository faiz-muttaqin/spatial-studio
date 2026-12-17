// POST GLB files to a disposable editor's /api/workspace-items, or PUT them to /api/artifacts.
// Runs in a container that shares the editor container's network namespace.
//   node probe_uploads.mjs item <concurrency> <file>...
//   node probe_uploads.mjs artifact 1 <file>...
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const base = 'http://127.0.0.1:3000'
const headers = { authorization: `Bearer ${process.env.PROBE_TOKEN}` }
const [mode, concurrency, ...files] = process.argv.slice(2)

async function send(file) {
  const bytes = fs.readFileSync(file)
  const name = path.basename(file)
  const started = performance.now()
  let url
  let init
  if (mode === 'artifact') {
    url = `${base}/api/artifacts/${createHash('sha256').update(bytes).digest('hex')}`
    init = { method: 'PUT', headers, body: bytes }
  } else {
    const form = new FormData()
    form.set('metadata', JSON.stringify({ name, dimensions: [1, 1, 1], offset: [0, 0, 0], scale: 1 }))
    form.set('model', new Blob([bytes], { type: 'model/gltf-binary' }), 'item.glb')
    form.set('picture', new Blob([new Uint8Array([255, 216, 255, 217])], { type: 'image/jpeg' }), 'item.jpg')
    url = `${base}/api/workspace-items`
    init = { method: 'POST', headers, body: form }
  }
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(180_000) })
    const body = (await response.text()).slice(0, 200)
    return {
      mode,
      file: name,
      bytes: bytes.length,
      status: response.status,
      seconds: +((performance.now() - started) / 1000).toFixed(3),
      body: body.replace(/workspace_[0-9a-f]+|[0-9a-f]{64}/g, '<id>'),
    }
  } catch (error) {
    return {
      mode,
      file: name,
      bytes: bytes.length,
      error: `${error.name}: ${error.cause?.code ?? error.message}`,
      seconds: +((performance.now() - started) / 1000).toFixed(3),
    }
  }
}

const width = Number(concurrency)
for (let i = 0; i < files.length; i += width) {
  const results = await Promise.all(files.slice(i, i + width).map(send))
  for (const result of results) console.log(JSON.stringify(result))
}
