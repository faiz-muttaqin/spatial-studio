// STL -> GLB with the same three.js calls as apps/editor/lib/import-item.ts `fromStl`
// (STLLoader, rotateX(-90deg), computeVertexNormals, GLTFExporter), run under Node.
//   node stl_to_glb.mjs <in.stl> <out.glb> <metres-per-unit>
// The editor scales the item afterwards from the unit the person picks; here the unit is
// applied to the vertices so the output can be measured in metres.
import fs from 'node:fs'

const three = '/tools/node_modules/three'
const { Mesh, MeshStandardMaterial } = await import(`${three}/build/three.module.js`)
const { STLLoader } = await import(`${three}/examples/jsm/loaders/STLLoader.js`)
const { GLTFExporter } = await import(`${three}/examples/jsm/exporters/GLTFExporter.js`)

globalThis.FileReader = class {
  readAsArrayBuffer(blob) {
    blob.arrayBuffer().then((buffer) => {
      this.result = buffer
      this.onloadend?.()
    })
  }
}

const [input, output, metresPerUnit] = process.argv.slice(2)
const file = fs.readFileSync(input)
const geometry = new STLLoader().parse(
  file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength),
)
geometry.scale(Number(metresPerUnit), Number(metresPerUnit), Number(metresPerUnit))
geometry.rotateX(-Math.PI / 2)
geometry.computeVertexNormals()
const mesh = new Mesh(geometry, new MeshStandardMaterial({ color: 0x92a9bc, roughness: 0.6 }))
mesh.material.name = 'slot_body'
const glb = await new GLTFExporter().parseAsync(mesh, { binary: true })
fs.writeFileSync(output, Buffer.from(glb))
