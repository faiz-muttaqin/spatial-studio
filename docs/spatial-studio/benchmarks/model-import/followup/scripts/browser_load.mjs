// Load one GLB in headless Chromium with three.js 0.187 and print one JSON line.
// Runs inside spatial-import-followup:browser with the GLB directory mounted at /in.
//   node browser_load.mjs <mode> <file.glb> [screenshot.png]
// Modes
//   import        GLTFLoader as apps/editor/lib/import-item.ts builds it: no decoders, blob: URLs only
//   viewer        meshopt + KTX2 + Draco, decoders served locally
//   viewer-cdn    as viewer, but Draco from the viewer's default gstatic.com path
// Rendering is SwiftShader (CPU). Times compare files on one machine; they are not device timings.
import fs from 'node:fs'
import http from 'node:http'
import { chromium } from 'playwright-core'

const [mode, file, screenshot] = process.argv.slice(2)
const size = Number(process.env.VIEW_SIZE ?? 640)

const page = `<!doctype html><meta charset="utf-8">
<style>html,body{margin:0;background:#ebeef1}</style>
<script type="importmap">{"imports":{
  "three":"/three/build/three.module.js","three/addons/":"/three/examples/jsm/"}}</script>
<script type="module">
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js'
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js'
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js'
window.run = async (mode, name, size) => {
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true })
  renderer.setSize(size, size)
  document.body.appendChild(renderer.domElement)
  let t = performance.now()
  const data = await (await fetch('/in/' + encodeURIComponent(name))).arrayBuffer()
  const fetchMs = performance.now() - t
  let loader
  if (mode === 'import') {
    const manager = new THREE.LoadingManager()
    manager.setURLModifier((url) => {
      if (!url.startsWith('blob:')) throw new Error('External resource')
      return url
    })
    loader = new GLTFLoader(manager)
  } else {
    loader = new GLTFLoader()
    loader.setMeshoptDecoder(MeshoptDecoder)
    loader.setKTX2Loader(new KTX2Loader().setTranscoderPath('/three/examples/jsm/libs/basis/').detectSupport(renderer))
    loader.setDRACOLoader(new DRACOLoader().setDecoderPath(
      mode === 'viewer-cdn' ? 'https://www.gstatic.com/draco/versioned/decoders/1.5.5/' : '/three/examples/jsm/libs/draco/gltf/'))
  }
  t = performance.now()
  const gltf = await loader.parseAsync(data, '')
  const parseMs = performance.now() - t
  const scene = new THREE.Scene()
  scene.background = new THREE.Color(0xebeef1)
  const key = new THREE.DirectionalLight(0xfff4e6, 2.4)
  key.position.set(3, 5, 4)
  scene.add(gltf.scene, new THREE.HemisphereLight(0xffffff, 0xe0e5ef, 2), key)
  gltf.scene.traverse((o) => { if (o.material) for (const m of [].concat(o.material)) m.side = THREE.DoubleSide })
  const box = new THREE.Box3().setFromObject(gltf.scene)
  const centre = box.getCenter(new THREE.Vector3())
  const radius = box.getSize(new THREE.Vector3()).length() * 0.55 || 1
  const camera = new THREE.OrthographicCamera(-radius, radius, radius, -radius, radius * 0.01, radius * 10)
  camera.position.copy(centre).addScaledVector(new THREE.Vector3(1, 0.8, 1.5).normalize(), radius * 3)
  camera.lookAt(centre)
  t = performance.now()
  renderer.render(scene, camera)
  renderer.getContext().finish()
  const firstFrameMs = performance.now() - t
  return {
    fetch_ms: Math.round(fetchMs), parse_ms: Math.round(parseMs), first_frame_ms: Math.round(firstFrameMs),
    triangles: renderer.info.render.triangles, draw_calls: renderer.info.render.calls,
    textures: renderer.info.memory.textures,
  }
}
window.ready = true
</script>`

const types = { '.js': 'text/javascript', '.wasm': 'application/wasm', '.glb': 'model/gltf-binary' }
const server = http.createServer((req, res) => {
  const url = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  if (url === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(page)
  const root = url.startsWith('/three/') ? '/tools/node_modules/three/' : '/in/'
  const path = root + url.replace(/^\/(three|in)\//, '')
  if (path.includes('..') || !fs.existsSync(path)) return res.writeHead(404).end()
  res.writeHead(200, {
    'content-type': types[path.slice(path.lastIndexOf('.'))] ?? 'application/octet-stream',
    'content-length': fs.statSync(path).size,
  })
  fs.createReadStream(path).pipe(res)
})
await new Promise((resolve) => server.listen(8000, '127.0.0.1', resolve))

const result = { mode, file }
let browser
try {
  browser = await chromium.launch({
    executablePath: '/usr/bin/chromium',
    args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-dev-shm-usage'],
  })
  const tab = await browser.newPage({ viewport: { width: size, height: size } })
  const crashed = new Promise((_, reject) => tab.on('crash', () => reject(new Error('page crashed'))))
  await tab.goto('http://127.0.0.1:8000/')
  await tab.waitForFunction('window.ready === true', null, { timeout: 30_000 })
  let timer
  const measured = await Promise.race([
    tab.evaluate(([m, f, s]) => window.run(m, f, s), [mode, file, size]),
    crashed,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout after 120 s')), 120_000)
    }),
  ])
  clearTimeout(timer)
  Object.assign(result, { ok: true }, measured)
  if (screenshot) await tab.locator('canvas').screenshot({ path: screenshot })
} catch (error) {
  Object.assign(result, { ok: false, error: String(error.message ?? error).split('\n')[0].slice(0, 300) })
}
console.log(JSON.stringify(result))
await browser?.close().catch(() => {})
server.close()
process.exit(0)
