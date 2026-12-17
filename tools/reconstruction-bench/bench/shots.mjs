// Open a scene in a running Spatial Studio with Chromium, save screenshots, and add a GLB to the item library
// with the signed-in session (that route takes no bearer token).
// usage: CHROMIUM=/path/to/chrome STUDIO=... PASSWORD=... node shots.mjs SCENE_ID OUT_PREFIX [MODEL.glb WIDTH HEIGHT DEPTH]
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'

const [scene, out, glb, ...size] = process.argv.slice(2)
const base = process.env.STUDIO ?? 'http://127.0.0.1:4399'
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] })
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
const errors = []
page.on('console', (message) => message.type() === 'error' && errors.push(message.text().slice(0, 200)))
page.on('pageerror', (error) => errors.push(`pageerror ${error.message.slice(0, 200)}`))
await page.goto(`${base}/login`)
await page.locator('input[type=password]').fill(process.env.PASSWORD ?? '')
await page.keyboard.press('Enter')
await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 20000 })
const result = {}
if (glb) {
  const model = readFileSync(glb).toString('base64')
  result.item = await page.evaluate(async ({ model, size }) => {
    const form = new FormData()
    form.set('metadata', JSON.stringify({ name: 'Reconstruction', dimensions: size, offset: [0, 0, 0], scale: 1 }))
    form.set('model', new Blob([Uint8Array.from(atob(model), (c) => c.charCodeAt(0))]), 'model.glb')
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 64
    form.set('picture', await new Promise((done) => canvas.toBlob(done, 'image/jpeg')), 'p.jpg')
    const response = await fetch('/api/workspace-items', { method: 'POST', body: form })
    const body = await response.json()
    return { status: response.status, dimensions: body.item?.dimensions, error: body.error }
  }, { model, size: size.map(Number) })
}
const started = Date.now()
await page.goto(`${base}/project/${scene}`)
await page.waitForSelector('canvas', { timeout: 30000 })
const loading = () => !document.body.innerText.includes('Still loading')
result.loaded = await page.waitForFunction(loading, { timeout: 150000, polling: 1000 }).then(() => true, () => false)
result.ready_ms = Date.now() - started
await page.waitForTimeout(8000)
await page.screenshot({ path: `${out}.png` })
// Frame the reconstruction: select it in the scene tree, then focus the camera on it.
await page.mouse.click(69, 109)
await page.waitForTimeout(3000)
result.tree = (await page.evaluate(() => document.body.innerText)).split('\n').filter((line) => /mesh|capture|scan|floor/i.test(line)).slice(0, 8)
await page.getByText('Reconstructed mesh').first().dblclick({ timeout: 10000 }).catch((error) => errors.push(`tree: ${error.message.slice(0, 80)}`))
await page.mouse.move(914, 448)
for (let i = 0; i < Number(process.env.ZOOM ?? 8); i += 1) {
  await page.mouse.wheel(0, -240)
  await page.waitForTimeout(400)
}
await page.waitForTimeout(6000)
await page.screenshot({ path: `${out}-mesh.png` })
result.errors = [...new Set(errors)].slice(0, 6)
console.log(JSON.stringify(result))
await browser.close()
