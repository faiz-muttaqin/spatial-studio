// Load exported GLBs in a disposable Spatial Studio and measure the real editor viewer.
//
// usage: STUDIO=http://127.0.0.1:4399 TOKEN=... PASSWORD=... CHROMIUM=/path/to/chrome node viewer.mjs OUT.jsonl GLB...
// Per GLB: whether the workspace item library admits it, then three cold loads of a project holding it as a scan
// layer, with frame times over a scripted orbit. Headless Chromium renders in software, so frame times only compare
// files with each other; they say nothing about a phone or a GPU. viewerbench.sh sets all of this up.
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const [out, ...files] = process.argv.slice(2)
const base = process.env.STUDIO
const here = dirname(fileURLToPath(import.meta.url))
writeFileSync(out, '')
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
})

async function signedIn() {
  const context = await browser.newContext({ viewport: { width: 1024, height: 700 } })
  const page = await context.newPage()
  await page.goto(`${base}/login`)
  await page.locator('input[type=password]').fill(process.env.PASSWORD)
  await page.keyboard.press('Enter')
  await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 30000 })
  return { context, page }
}

async function admission(glb) {
  const { context, page } = await signedIn()
  const result = await page.evaluate(async (model) => {
    const form = new FormData()
    form.set('metadata', JSON.stringify({ name: 'bench', dimensions: [1, 1, 1], offset: [0, 0, 0], scale: 1 }))
    form.set('model', new Blob([Uint8Array.from(atob(model), (c) => c.charCodeAt(0))]), 'model.glb')
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 64
    form.set('picture', await new Promise((done) => canvas.toBlob(done, 'image/jpeg')), 'p.jpg')
    const response = await fetch('/api/workspace-items', { method: 'POST', body: form })
    return { status: response.status, body: (await response.text()).slice(0, 300) }
  }, readFileSync(glb).toString('base64'))
  await context.close()
  return { admitted: result.status === 201, status: result.status, ...(result.status === 201 ? {} : { body: result.body }) }
}

async function load(sceneId) {
  const { context, page } = await signedIn()
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message.slice(0, 200)))
  const t0 = Date.now()
  let fetched = null
  page.on('requestfinished', (request) => {
    if (fetched === null && /\/api\/artifacts\/[0-9a-f]{64}/.test(request.url())) fetched = Date.now() - t0
  })
  await page.goto(`${base}/project/${sceneId}`)
  await page.waitForSelector('canvas', { timeout: 120000 })
  const ready = await page
    .waitForFunction(() => !document.body.innerText.includes('Still loading'), null, { timeout: 180000, polling: 500 })
    .then(() => Date.now() - t0, () => null)
  await page.waitForTimeout(6000)
  await page.evaluate(() => {
    window.__frames = []
    const tick = (t) => {
      window.__frames.push(t)
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  await page.mouse.move(750, 450)
  await page.mouse.down({ button: 'right' })
  const start = Date.now()
  for (let i = 0; Date.now() - start < 12000; i += 1) {
    await page.mouse.move(750 + 120 * Math.sin(i / 3), 450 + 40 * Math.cos(i / 3))
    await page.waitForTimeout(120)
  }
  await page.mouse.up({ button: 'right' })
  const frames = await page.evaluate(() => window.__frames)
  const heap = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? null)
  await context.close()
  const gaps = frames.slice(1).map((t, i) => t - frames[i]).sort((a, b) => a - b)
  const at = (q) => (gaps.length ? Math.round(gaps[Math.floor(q * (gaps.length - 1))]) : null)
  return {
    artifact_ms: fetched,
    ready_ms: ready,
    frames: frames.length,
    frame_p50_ms: at(0.5),
    frame_p95_ms: at(0.95),
    js_heap_mb: heap === null ? null : Math.round(heap / 1e6),
    errors: errors.slice(0, 3),
  }
}

for (const glb of files) {
  const name = basename(glb, '.glb')
  const bytes = readFileSync(glb)
  const doc = JSON.parse(bytes.subarray(20, 20 + bytes.readUInt32LE(12)).toString())
  const extras = doc.scenes[0].extras
  const head = { file: `${basename(dirname(glb))}/${name}`, glb_mb: +(bytes.length / 1e6).toFixed(2), texture: extras.texture?.size ?? null, nodes: doc.nodes.map((n) => n.name) }
  appendFileSync(out, `${JSON.stringify({ stage: 'admission', ...head, ...(await admission(glb)) })}\n`)
  const created = execFileSync('bun', [join(here, 'studio.ts'), name, glb], { encoding: 'utf8' })
  const { sceneId, mesh_bytes_identical } = JSON.parse(created.trim().split('\n').pop())
  for (let trial = 1; trial <= 3; trial += 1) {
    const row = { stage: 'viewer', ...head, trial, bytes_identical: mesh_bytes_identical, ...(await load(sceneId).catch((e) => ({ error: String(e).slice(0, 300) }))) }
    appendFileSync(out, `${JSON.stringify(row)}\n`)
    console.log(JSON.stringify(row))
  }
}
await browser.close()
