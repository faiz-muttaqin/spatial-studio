import { afterEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * The idle timeout against a real request body under Node, the way the editor receives one: a
 * Node HTTP server whose request is wrapped in undici's `Request` (as Next does), and a raw
 * socket client that sends part of its body and goes silent. Under Node, cancelling such a body
 * waits for the pending read, so a receiver that awaited its cancel held the session, its disk
 * reservation and its partial file until Node's own request timeout. Bun's streams do not show
 * this, so the scenario runs in `node` against the built package (`bun run build` first).
 */

const dist = join(import.meta.dir, '../../../dist/imports/upload/index.js')
const node = Bun.which('node')
let dir = ''

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = ''
})

const SCRIPT = String.raw`
import http from 'node:http'
import net from 'node:net'
import { readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
const [, , distPath, dir] = process.argv
const { ImportUploadStore } = await import(distPath)
const MiB = 1024 * 1024
// Room for one 1000-byte body beside the reserve, not two: a leaked reservation shows.
const store = await ImportUploadStore.open({
  databasePath: join(dir, 'pascal.db'),
  freeBytes: async () => 64 * MiB + 1500,
  idleTimeoutMs: 300,
  sweepIntervalMs: 0,
  log: () => {},
})
const created = await store.createImportJob({
  principal: 'admin',
  profile: 'balanced',
  files: [
    { path: 'model.blend', role: 'primary', bytes: 1000 },
    { path: 'tex.png', role: 'dependency', bytes: 1000 },
  ],
})
const [first, second] = created.uploads
const server = http.createServer(async (req, res) => {
  const upload = req.url === '/first' ? first : second
  const body = new Request('http://editor.test/', { method: 'PUT', body: req, duplex: 'half' }).body
  const result = await store.receiveUpload(upload.uploadId, upload.token, body, {
    contentLength: Number(req.headers['content-length']),
  })
  res.end(result.ok ? 'ok' : result.code)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address()

function put(path, length, bytes) {
  return new Promise((resolve) => {
    const started = Date.now()
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write('PUT ' + path + ' HTTP/1.1\r\nHost: editor.test\r\nContent-Length: ' + length + '\r\n\r\n')
      socket.write(Buffer.alloc(bytes, 1))
    })
    let text = ''
    socket.on('data', (chunk) => {
      text += chunk
      const body = text.split('\r\n\r\n')[1]
      if (body) {
        socket.destroy()
        resolve({ answer: body, ms: Date.now() - started })
      }
    })
    setTimeout(() => {
      socket.destroy()
      resolve({ answer: null, ms: Date.now() - started })
    }, 5000)
  })
}

const stalled = await put('/first', 1000, 100)
const view = store.getImportJob(created.job.id)
const stagingDir = join(store.root, created.job.id, 'staging')
const staging = existsSync(stagingDir) ? readdirSync(stagingDir) : []
const other = await put('/second', 1000, 1000)
const reissued = await store.reissueUpload(created.job.id, first.fileId)
console.log(JSON.stringify({
  stalled,
  session: view.files.find((f) => f.id === first.fileId).upload.state,
  staging,
  other: other.answer,
  reissued: reissued.ok === false ? reissued.code : 'issued',
}))
server.close()
store.close()
process.exit(0)
`

test.skipIf(!node)(
  'a client that goes silent mid-body is dropped on a real Node request',
  () => {
    expect(existsSync(dist)).toBe(true)
    dir = mkdtempSync(join(tmpdir(), 'imports-node-body-'))
    const script = join(dir, 'scenario.mjs')
    writeFileSync(script, SCRIPT)
    const run = spawnSync(node as string, [script, dist, dir], {
      encoding: 'utf8',
      timeout: 20_000,
    })
    const line = run.stdout.trim().split('\n').pop() ?? ''
    if (!line.startsWith('{')) throw new Error(`scenario failed: ${run.stderr.slice(-2000)}`)
    const outcome = JSON.parse(line)
    expect(outcome.stalled.answer).toBe('stalled')
    // Dropped at the idle timeout (300 ms), not at Node's request timeout.
    expect(outcome.stalled.ms).toBeLessThan(3000)
    expect(outcome.session).toBe('failed')
    expect(outcome.staging).toEqual([])
    // The disk reservation was released, and the file can be offered again.
    expect(outcome.other).toBe('ok')
    expect(outcome.reissued).toBe('issued')
  },
  30_000,
)
