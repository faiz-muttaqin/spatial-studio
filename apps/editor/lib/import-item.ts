import { isEmbeddedItemGlb, MAX_ITEM_BYTES } from '@pascal-app/core'
import { disposeObject3DResources } from '@pascal-app/viewer'
import {
  Box3,
  Color,
  DirectionalLight,
  HemisphereLight,
  LoadingManager,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  OrthographicCamera,
  Scene,
  Vector3,
  WebGLRenderer,
} from 'three'
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { STLLoader } from 'three/addons/loaders/STLLoader.js'

async function fromStl(data: ArrayBuffer) {
  const view = new DataView(data)
  if (
    data.byteLength < 84 ||
    (84 + 50 * view.getUint32(80, true) !== data.byteLength &&
      !new TextDecoder().decode(data.slice(0, 9)).includes('solid'))
  )
    throw new Error('Invalid STL')
  const geometry = new STLLoader().parse(data)
  // CAD solids use Z up. Bake the axis conversion so all subsequent sizes are Y up.
  geometry.rotateX(-Math.PI / 2)
  geometry.computeVertexNormals()
  const model = new Mesh(geometry, new MeshStandardMaterial({ color: 0x92a9bc, roughness: 0.6 }))
  model.material.name = 'slot_body'
  try {
    const glb = await new GLTFExporter().parseAsync(model, { binary: true })
    if (!(glb instanceof ArrayBuffer)) throw new Error('Invalid export')
    return glb
  } finally {
    disposeObject3DResources(model)
  }
}

function renderPicture(root: Object3D, bounds: Box3) {
  const scene = new Scene()
  scene.background = new Color(0xebeef1)
  const key = new DirectionalLight(0xfff4e6, 2.4)
  key.position.set(3, 5, 4)
  scene.add(root, new HemisphereLight(0xffffff, 0xe0e5ef, 2), key)
  const center = bounds.getCenter(new Vector3())
  const radius = bounds.getSize(new Vector3()).length() * 0.55
  const camera = new OrthographicCamera(
    -radius,
    radius,
    radius,
    -radius,
    radius * 0.01,
    radius * 10,
  )
  camera.position.copy(center).addScaledVector(new Vector3(1, 0.8, 1.5), radius * 2)
  camera.lookAt(center)
  const renderer = new WebGLRenderer({ antialias: true })
  try {
    renderer.setSize(320, 320)
    renderer.render(scene, camera)
    return renderer.domElement.toDataURL('image/jpeg', 0.9)
  } finally {
    renderer.dispose()
    renderer.forceContextLoss()
  }
}

export async function prepareItem(file: File) {
  if (!/\.(glb|stl)$/i.test(file.name) || file.size > MAX_ITEM_BYTES)
    throw new Error('Invalid file')
  const stl = /\.stl$/i.test(file.name)
  const data = await file.arrayBuffer()
  const glb = stl ? await fromStl(data) : data
  if (!isEmbeddedItemGlb(new Uint8Array(glb))) throw new Error('Expected a self-contained GLB')
  const manager = new LoadingManager()
  manager.setURLModifier((url) => {
    if (!url.startsWith('blob:')) throw new Error('External resource')
    return url
  })
  const { scene } = await new GLTFLoader(manager).parseAsync(glb, '')
  try {
    const box = new Box3().setFromObject(scene, true)
    const size = box.getSize(new Vector3())
    if (!size.toArray().every((n) => Number.isFinite(n) && n > 0)) throw new Error('Invalid size')
    const bottom = box.getCenter(new Vector3())
    bottom.y = box.min.y
    const preview = renderPicture(scene, box)
    return { glb, preview, size, bottom, stl }
  } finally {
    disposeObject3DResources(scene)
  }
}

export type PreparedItem = Awaited<ReturnType<typeof prepareItem>>

export async function uploadItem(model: PreparedItem, name: string, scale: number) {
  const form = new FormData()
  form.set(
    'metadata',
    JSON.stringify({
      name,
      scale,
      dimensions: model.size.clone().multiplyScalar(scale).toArray(),
      offset: model.bottom.clone().multiplyScalar(-scale).toArray(),
    }),
  )
  form.set('model', new Blob([model.glb], { type: 'model/gltf-binary' }), 'item.glb')
  form.set('picture', await (await fetch(model.preview)).blob(), 'item.jpg')
  const response = await fetch('/api/workspace-items', { method: 'POST', body: form })
  if (!response.ok) throw new Error('Save failed')
  return (await response.json()).item
}
