// Decode Draco / meshopt / quantization to a plain float GLB so it can be measured.
// Run inside spatial-import-followup:gltf:  node decode_glb.mjs <out-dir> <file.glb>...
import { createRequire } from 'node:module'
import path from 'node:path'

const load = createRequire('/tools/package.json')
const { NodeIO } = load('@gltf-transform/core')
const { ALL_EXTENSIONS } = load('@gltf-transform/extensions')
const { dequantize, unpartition } = load('@gltf-transform/functions')
const draco = load('draco3dgltf')
const { MeshoptDecoder } = load('meshoptimizer')

await MeshoptDecoder.ready
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
  'draco3d.decoder': await draco.createDecoderModule(),
  'meshopt.decoder': MeshoptDecoder,
})
const [outDir, ...files] = process.argv.slice(2)
for (const file of files) {
  const document = await io.read(file)
  for (const extension of document.getRoot().listExtensionsUsed()) {
    if (['KHR_draco_mesh_compression', 'EXT_meshopt_compression'].includes(extension.extensionName))
      extension.dispose()
  }
  await document.transform(dequantize(), unpartition())
  await io.write(path.join(outDir, path.basename(file)), document)
}
