// Bundles the render page into dist/page: one script and one HTML file, which the Chromium
// driver serves to its own browser. Nothing in it reaches the editor or Next.
import { cp, mkdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(root, 'dist/page')
await rm(out, { recursive: true, force: true })
await mkdir(out, { recursive: true })

const result = await build({
  entryPoints: [join(root, 'src/page/main.tsx')],
  outfile: join(out, 'render.js'),
  bundle: true,
  // A module: three resolves its decoders against `import.meta.url`.
  format: 'esm',
  platform: 'browser',
  target: 'es2023',
  jsx: 'automatic',
  minify: true,
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'warning',
  metafile: true,
  loader: { '.css': 'empty' },
})
const forbidden = Object.keys(result.metafile.inputs).filter((path) =>
  /(?:^|\/)(?:packages\/editor|node_modules\/(?:@pascal-app\/editor|next))(?:\/|$)/.test(path),
)
if (forbidden.length) throw new Error(`The page must not bundle the editor or Next: ${forbidden}`)
await cp(join(root, 'src/page/index.html'), join(out, 'index.html'))
// The texture and model decoders the viewer would fetch from a CDN: the page has no network.
const three = join(
  dirname(createRequire(import.meta.url).resolve('three/package.json')),
  'examples/jsm/libs',
)
await cp(join(three, 'basis'), join(out, 'decoders/basis'), { recursive: true })
await cp(join(three, 'draco/gltf'), join(out, 'decoders/draco'), { recursive: true })
const size = result.metafile.outputs[join('dist/page/render.js')]?.bytes ?? 0
console.log(`scene page: ${(size / 1024 / 1024).toFixed(1)} MiB`)
