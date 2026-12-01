import {
  configureArtifactStore,
  emitter,
  levelGradeStanding,
  loadPlugin,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { sceneViewInterior } from '@pascal-app/core/agent-operations'
import { renderPlugin } from '@pascal-app/nodes/render'
import {
  configureViewer,
  createPlainSnapshotPipeline,
  createSnapshotPipeline,
  GRID_LAYER,
  itemLightsForCapture,
  pendingSceneBuildCount,
  presentLevelsForCapture,
  type SnapshotPipeline,
  snapLevelsToTruePositions,
  temporarilyGroundWindowForCapture,
  temporarilyHideNodeTypes,
  temporarilyShowPresentation,
  temporarilyVeilGround,
  temporarilyWithoutAmbiance,
  useSceneAtmosphere,
  useViewer,
  Viewer,
} from '@pascal-app/viewer'
import { useThree } from '@react-three/fiber'
import type { PageApi, PageCapture, RenderRequest, RenderScene } from '@spatial-studio/scene-view'
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import * as THREE from 'three'
import { ClippingGroup, type WebGPURenderer } from 'three/webgpu'

/** The page's own origin: the driver answers it for catalogue models, textures and artifacts. */
const ASSET_ORIGIN = location.origin

/** A scene that stops settling for this long holds a node no system will ever build. */
const BUILD_STALL_MS = 15_000
const BUILD_MAX_MS = 90_000

type Restore = () => void

type Three = {
  gl: WebGPURenderer
  scene: THREE.Scene
  atmosphere: ReturnType<typeof useSceneAtmosphere>
  advance: (timestamp: number, runGlobalEffects?: boolean) => void
}

const page = {
  three: null as Three | null,
  sceneReady: false,
  setSceneKey: (_key: number) => {},
  setPaused: (_paused: boolean) => {},
  perspective: null as { camera: THREE.PerspectiveCamera; pipeline: SnapshotPipeline } | null,
  orthographic: null as { camera: THREE.OrthographicCamera; pipeline: SnapshotPipeline } | null,
}

// Compiled pieces are read through the driver, by their hash.
configureArtifactStore({
  url: (sha256) => `${ASSET_ORIGIN}/artifacts/${sha256}`,
  put: async (sha256) => sha256,
  text: async (sha256) => {
    const response = await fetch(`${ASSET_ORIGIN}/artifacts/${sha256}`)
    return response.ok ? response.text() : null
  },
})
configureViewer({
  assetsBaseUrl: ASSET_ORIGIN,
  sfxBaseUrl: `${ASSET_ORIGIN}/audios/sfx`,
  iconsBaseUrl: `${ASSET_ORIGIN}/icons`,
  decoders: {
    basisPath: `${ASSET_ORIGIN}/decoders/basis/`,
    dracoPath: `${ASSET_ORIGIN}/decoders/draco/`,
  },
})

/** The viewer's own look for each light a view can ask for. */
const LIGHTING = {
  day: { timeOfDay: 'midday', weather: 'fair' },
  overcast: { timeOfDay: 'midday', weather: 'overcast' },
  sunset: { timeOfDay: 'golden', weather: 'fair' },
  dusk: { timeOfDay: 'blue', weather: 'fair' },
  night: { timeOfDay: 'night', weather: 'clear' },
} as const

/**
 * `full` draws the editor's own snapshot (ambient occlusion and ink edges); `fast` draws the scene
 * as the renderer does, which a software renderer finishes several times sooner.
 */
const createPipeline =
  new URLSearchParams(location.search).get('quality') === 'fast'
    ? createPlainSnapshotPipeline
    : createSnapshotPipeline

const debug = new URLSearchParams(location.search).has('debug')
const began = performance.now()
/** Timings for a person tuning the host: `PASCAL_VIEW_DEBUG=1` prints them. */
const trace = (step: string) => {
  if (debug)
    console.info(`[scene-view] ${((performance.now() - began) / 1000).toFixed(1)}s ${step}`)
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function untilSceneBuilt(): Promise<void> {
  const started = performance.now()
  let pending = pendingSceneBuildCount()
  let changedAt = started
  while (pending > 0) {
    const now = performance.now()
    if (now - changedAt > BUILD_STALL_MS || now - started > BUILD_MAX_MS) break
    await wait(100)
    const next = pendingSceneBuildCount()
    if (next !== pending) {
      pending = next
      changedAt = performance.now()
    }
  }
}

/** Frames run by hand, so the viewer's systems build the walls and materials the picture shows. */
async function pumpFrames(three: Three, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    three.advance(performance.now() / 1000, true)
    await wait(16)
  }
}

/**
 * The children of `root` gathered under one ClippingGroup for the length of a render. The WebGPU
 * renderer clips only through such groups; `clipShadows` cuts the shadows too, so light reaches
 * past the cut.
 */
function clipSceneFor(root: THREE.Object3D, constant: number): Restore {
  const group = new ClippingGroup()
  group.clippingPlanes = [new THREE.Plane(new THREE.Vector3(0, -1, 0), constant)]
  group.enabled = true
  group.clipShadows = true
  const children = [...root.children]
  for (const child of children) group.add(child)
  root.add(group)
  return () => {
    for (const child of children) root.add(child)
    root.remove(group)
  }
}

/** One floor seen from inside, for one render: the editor's cut, from core's own plan of it. */
function interiorCutaway(
  levelId: string,
  restore: (callback: Restore) => void,
  camera: THREE.Camera,
): void {
  const { nodes } = useScene.getState()
  const { cutHeight, hiddenIds } = sceneViewInterior(nodes, levelId)
  const floor = sceneRegistry.nodes.get(levelId)
  if (!floor) throw new Error('The floor to look inside is not built yet.')
  for (const id of hiddenIds) {
    const object = sceneRegistry.nodes.get(id)
    if (!object?.visible) continue
    object.visible = false
    restore(() => {
      object.visible = true
    })
  }
  restore(temporarilyShowPresentation(floor))
  restore(clipSceneFor(floor, cutHeight))
  const standing = levelGradeStanding(nodes, levelId)
  if (standing === 'below-grade') restore(temporarilyVeilGround(true))
  else {
    restore(temporarilyVeilGround(false))
    restore(temporarilyGroundWindowForCapture(camera, nodes, levelId))
  }
}

async function cameraFor(three: Three, request: Omit<RenderRequest, 'scene'>) {
  const { pose, size } = request
  if (pose.projection === 'orthographic') {
    if (!page.orthographic) {
      const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 2000)
      camera.layers.disable(GRID_LAYER)
      const pipeline = await createPipeline({
        renderer: three.gl,
        scene: three.scene,
        camera,
        atmosphere: three.atmosphere,
      })
      if (!pipeline) throw new Error('The renderer cannot take a picture here.')
      page.orthographic = { camera, pipeline }
    }
    const { camera, pipeline } = page.orthographic
    const halfW = pose.viewWidth / 2
    const halfH = halfW / (size.w / size.h)
    camera.position.set(...pose.position)
    camera.up.set(0, 1, 0)
    camera.lookAt(...pose.target)
    camera.left = -halfW
    camera.right = halfW
    camera.top = halfH
    camera.bottom = -halfH
    camera.zoom = 1
    camera.near = 0.1
    camera.far = 2000
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld()
    return { camera, pipeline }
  }
  if (!page.perspective) {
    const camera = new THREE.PerspectiveCamera(60, size.w / size.h, 0.05, 2000)
    camera.layers.disable(GRID_LAYER)
    const pipeline = await createPipeline({
      renderer: three.gl,
      scene: three.scene,
      camera,
      atmosphere: three.atmosphere,
    })
    if (!pipeline) throw new Error('The renderer cannot take a picture here.')
    page.perspective = { camera, pipeline }
  }
  const { camera, pipeline } = page.perspective
  camera.position.set(...pose.position)
  camera.up.set(0, 1, 0)
  camera.lookAt(...pose.target)
  camera.fov = pose.fov
  camera.aspect = size.w / size.h
  camera.near = 0.05
  camera.far = 2000
  camera.updateProjectionMatrix()
  camera.updateMatrixWorld()
  return { camera, pipeline }
}

async function capture(request: Omit<RenderRequest, 'scene'>): Promise<PageCapture> {
  const three = page.three
  if (!three) throw new Error('The viewer is not mounted.')
  const { size, interior, presentation, lighting } = request
  trace('capture start')
  await untilSceneBuilt()
  trace('scene built')
  const viewer = useViewer.getState()
  // The finished house, whatever a stored preference says: walls whole, storeys stacked, the
  // materials' own look.
  viewer.setWallMode('up')
  viewer.setLevelMode('stacked')
  viewer.setTextures(true)
  viewer.setColorPreset('clay')
  // The window has been sized for the picture: the canvas follows on a frame or two.
  const resized = performance.now()
  while (
    (three.gl.domElement.width !== size.w || three.gl.domElement.height !== size.h) &&
    performance.now() - resized < 10_000
  ) {
    three.advance(performance.now() / 1000, true)
    await wait(50)
  }
  trace(`canvas ${three.gl.domElement.width}x${three.gl.domElement.height}`)
  const light = lighting ? LIGHTING[lighting] : LIGHTING.day
  viewer.setTimeOfDay(light.timeOfDay)
  viewer.setWeather(light.weather)
  await pumpFrames(three, 2)
  await untilSceneBuilt()
  trace('frames pumped')
  // The live view stops drawing: a software renderer has one core for the picture.
  page.setPaused(true)
  await wait(100)

  const { camera, pipeline } = await cameraFor(three, request)
  const restores: Restore[] = []
  const restore = (callback: Restore) => {
    restores.push(callback)
  }
  try {
    restore(temporarilyWithoutAmbiance())
    restore(temporarilyHideNodeTypes(['guide', 'spawn', 'scan']))
    restore(snapLevelsToTruePositions())
    emitter.emit('thumbnail:before-capture', { wholeWalls: true })
    restore(() => emitter.emit('thumbnail:after-capture', undefined))
    if (presentation) restore(presentLevelsForCapture(presentation))
    if (interior) interiorCutaway(interior.levelId, restore, camera)
    else {
      restore(temporarilyVeilGround(false))
      restore(temporarilyGroundWindowForCapture(camera, useScene.getState().nodes))
    }
    restore(itemLightsForCapture(three.scene, camera))
    pipeline.applyEnvironment({
      theme: useViewer.getState().sceneAppearance,
      transparent: false,
      grade: useViewer.getState().shading === 'rendered',
      edges: useViewer.getState().edges,
      camera,
    })
    // The scene pass renders once per node frame, and only the animation loop advances it.
    ;(
      three.gl as unknown as { _nodes?: { nodeFrame?: { update?: () => void } } }
    )._nodes?.nodeFrame?.update?.()
    const result = await pipeline.capture({
      captureMode: 'standard',
      standardSize: size,
      mime: 'image/png',
    })
    trace('captured')
    const bytes = new Uint8Array(await result.blob.arrayBuffer())
    let binary = ''
    for (let i = 0; i < bytes.length; i += 0x8000)
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    return {
      png: btoa(binary),
      width: result.outW,
      height: result.outH,
      ...(presentation ? { presentation } : {}),
    }
  } finally {
    for (const undo of restores.reverse()) undo()
    page.setPaused(false)
  }
}

function Capturer() {
  const gl = useThree((state) => state.gl) as unknown as WebGPURenderer
  const scene = useThree((state) => state.scene)
  const advance = useThree((state) => state.advance)
  const atmosphere = useSceneAtmosphere()
  useEffect(() => {
    page.three = { gl, scene, atmosphere, advance }
    // A new atmosphere source builds new pipelines.
    page.perspective?.pipeline.dispose()
    page.orthographic?.pipeline.dispose()
    page.perspective = null
    page.orthographic = null
  }, [gl, scene, atmosphere, advance])
  return null
}

function App() {
  const [key, setKey] = useState(0)
  const [paused, setPaused] = useState(false)
  page.setSceneKey = setKey
  page.setPaused = setPaused
  return (
    <Viewer
      defaultRender={{ textures: true, colorPreset: 'clay' }}
      disablePostFx
      onSceneReadyChange={(ready) => {
        page.sceneReady = ready
      }}
      renderPaused={paused}
      sceneReadyKey={key}
      sceneReadyMaxWaitMs={BUILD_MAX_MS}
      selectionManager="custom"
    >
      <Capturer />
    </Viewer>
  )
}

const api: PageApi = {
  ready: false,
  async load(input: RenderScene) {
    page.sceneReady = false
    useScene.getState().setScene(input.nodes as never, input.rootNodeIds as never, {
      materials: input.materials as never,
      collections: input.collections as never,
      installedPlugins: input.installedPlugins as never,
    })
    trace('scene set')
    page.setSceneKey(Date.now())
    const started = performance.now()
    let last = 0
    while (!page.sceneReady && performance.now() - started < BUILD_MAX_MS) {
      await wait(50)
      if (debug && performance.now() - last > 1000) {
        last = performance.now()
        trace(`waiting: ${pendingSceneBuildCount()} pending`)
      }
    }
    if (!page.sceneReady) throw new Error('The scene did not finish building.')
    trace('scene ready')
  },
  capture,
}
Object.assign(window, { pascalRender: api })

async function start() {
  await loadPlugin(renderPlugin)
  const host = document.getElementById('root')
  if (!host) throw new Error('No root element')
  createRoot(host).render(<App />)
  // Ready once the canvas has a renderer to draw with.
  const started = performance.now()
  while (!page.three && performance.now() - started < 60_000) await wait(50)
  api.ready = page.three !== null
}
void start()
