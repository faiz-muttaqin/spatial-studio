#!/usr/bin/env node
// Saves a Pascal scene file (MCP `export_json`, or the editor's JSON export) as a GLB, with no
// editor open: the headless picture page builds the scene and runs the editor's portable export.
//
//   PASCAL_VIEW_CHROMIUM=/path/to/chrome node tools/realism/export-glb.mjs scene.json out.glb
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../..')
const fromPage = createRequire(join(repo, 'packages/scene-view-page/package.json'))
const fromDriver = createRequire(join(repo, 'packages/scene-view/package.json'))

const [input, output] = process.argv.slice(2)
if (!(input && output)) {
  console.error('Usage: node tools/realism/export-glb.mjs <scene.json> <out.glb>')
  process.exit(2)
}

const executablePath = process.env.PASCAL_VIEW_CHROMIUM
if (!executablePath) {
  console.error('Set PASCAL_VIEW_CHROMIUM to a Chrome or Chromium binary.')
  process.exit(2)
}

const scene = JSON.parse(await readFile(input, 'utf8'))
const graph = scene.nodes ? scene : scene.graph
if (!graph?.nodes) {
  console.error(`${input} is not a Pascal scene: it has no "nodes".`)
  process.exit(2)
}

const build = await mkdtemp(join(tmpdir(), 'pascal-export-'))
const esbuild = fromPage('esbuild')
await esbuild.build({
  entryPoints: [join(here, 'export-page.tsx')],
  outfile: join(build, 'render.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2023',
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'error',
  loader: { '.css': 'empty' },
})

const origin = 'http://scene-view.localhost'
// three does not export its package.json to Node, so start from the entry: <three>/build/*.
const libs = join(dirname(fromPage.resolve('three')), '../examples/jsm/libs')
const assets = resolve(process.env.PASCAL_VIEW_ASSETS_DIR ?? join(repo, 'apps/editor/public'))
const types = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json' }

const contained = (root, path) => {
  const file = normalize(join(root, path))
  return file.startsWith(`${root}${sep}`) ? file : null
}
// Pieces authored with code are compiled models kept by hash beside the MCP server's database.
const database =
  process.env.PASCAL_DB_PATH ??
  (process.env.PASCAL_DATA_DIR ? join(process.env.PASCAL_DATA_DIR, 'pascal.db') : null)
const artifacts =
  process.env.PASCAL_VIEW_ARTIFACTS_DIR ?? (database ? `${database}.artifacts` : null)

const fileFor = (pathname) => {
  const path = decodeURIComponent(pathname)
  const hash = /^\/artifacts\/([0-9a-f]{64})$/.exec(path)?.[1]
  if (hash) return artifacts ? join(resolve(artifacts), hash) : null
  if (path === '/' || path === '/index.html')
    return join(repo, 'packages/scene-view-page/src/index.html')
  if (path === '/render.js') return join(build, 'render.js')
  if (path.startsWith('/decoders/basis/'))
    return contained(join(libs, 'basis'), path.slice('/decoders/basis/'.length))
  if (path.startsWith('/decoders/draco/'))
    return contained(join(libs, 'draco/gltf'), path.slice('/decoders/draco/'.length))
  return contained(assets, path)
}

// Textures the folder lacks can be fetched from another origin, as `view_scene` does.
const assetsUrl = process.env.PASCAL_VIEW_ASSETS_URL?.replace(/\/+$/, '')
const missing = new Set()

const { chromium } = fromDriver('playwright-core')
const browser = await chromium.launch({
  executablePath,
  args: [
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist',
    '--disable-dev-shm-usage',
  ],
})
try {
  const page = await browser.newPage()
  const problems = []
  page.on('pageerror', (error) => problems.push(error.message))
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    const file = url.origin === origin ? fileFor(url.pathname) : null
    if (!(file && existsSync(file))) {
      if (assetsUrl && url.origin === origin) {
        const response = await route
          .fetch({ url: `${assetsUrl}${url.pathname}`, maxRedirects: 0 })
          .catch(() => null)
        if (response?.ok()) return route.fulfill({ response })
      }
      if (url.origin === origin) missing.add(url.pathname)
      return route.fulfill({ status: 404, body: 'not found' })
    }
    await route.fulfill({
      status: 200,
      body: await readFile(file),
      contentType: types[extname(file)] ?? 'application/octet-stream',
    })
  })
  await page.goto(`${origin}/index.html`, { waitUntil: 'load' })
  await page.waitForFunction(() => window.pascalRender?.ready === true && window.pascalExport)
  await page.evaluate((input) => window.pascalRender.load(input), graph)
  const { glb, warnings } = await page.evaluate(() => window.pascalExport())
  const bytes = Buffer.from(glb, 'base64')
  const pieces = [...missing].filter((path) => path.startsWith('/artifacts/'))
  if (pieces.length)
    throw new Error(
      `${pieces.length} authored pieces could not be read, so the GLB would miss them. Set PASCAL_VIEW_ARTIFACTS_DIR to the MCP server's "<database>.artifacts" folder.`,
    )
  await writeFile(output, bytes)
  for (const warning of warnings) console.warn(`warning: ${warning}`)
  const textures = [...missing].filter((path) => path.startsWith('/material/'))
  if (textures.length)
    console.warn(
      `warning: ${textures.length} textures are missing and draw white, for example ${textures[0]}. Set PASCAL_VIEW_ASSETS_URL or use a finish whose files are in ${assets}.`,
    )
  if (problems.length) console.warn(`page errors: ${problems.slice(0, 3).join(' | ')}`)
  console.log(`${output}: ${(bytes.length / 1024 / 1024).toFixed(2)} MiB`)
} finally {
  await browser.close()
  await rm(build, { recursive: true, force: true })
}
