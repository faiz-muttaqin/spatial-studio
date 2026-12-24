'use client'

import {
  acquireSceneReadOnlyLease,
  initSpatialGridSync,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import { applySceneGraphToEditor, type SceneGraph, useReducedMotion } from '@pascal-app/editor'
import {
  holdViewerFrames,
  InteractiveSystem,
  LiveWalkthroughController,
  requestViewerFrame,
  SceneEnvironment,
  useFirstPersonHud,
  useViewer,
  Viewer,
} from '@pascal-app/viewer'
import { ViewerStage, WalkthroughHud, WalkthroughTouchControls } from '@pascal-app/viewer/ui'
import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import type { PerspectiveCamera } from 'three'
import { ViewerErrorBoundary } from '@/components/viewer-error-boundary'
import { useLocalArtifactStore } from '@/lib/local-artifact-store'
import {
  ORBIT_OPENING_ANGLE,
  type Orbit,
  orbitAround,
  orbitPose,
  visibleBuildingPoints,
} from '@/lib/opening-view'
import { requestWalkthroughPointerLock } from '@/lib/walkthrough-pointer-lock'

const THREE_D_ONLY = ['3d'] as const
const COARSE_POINTER = '(pointer: coarse)'
const DRONE_LAP_SECONDS = 60
/** The most one frame may advance the drone, so a stall does not make it jump. */
const DRONE_MAX_STEP_SECONDS = 0.1
const TAU = Math.PI * 2
/** Sent to the page around the frame, which can keep a picture in front until then. */
const READY_MESSAGE = { type: 'spatial-studio:walk-ready' }
const EMPTY_SCENE_POSE: ReturnType<typeof orbitPose> = { position: [30, 30, 30], target: [0, 0, 0] }
/** The most of the picture's height the building makes room for the start bar in. */
const MAX_COVERED = 0.45

/**
 * A walk-only shared project, for `/embed/<id>`: a drone view circles the building until the
 * visitor starts walking, and walking is the only thing a visitor can steer. There are no orbit
 * controls, selection or plan here, and the scene is read-only in the page as it is on the server.
 */
export function WalkViewer({ id, name, graph }: { id: string; name: string; graph: SceneGraph }) {
  const [loaded, setLoaded] = useState(false)
  const [sceneReady, setSceneReady] = useState(false)
  const [barHeight, setBarHeight] = useState(0)
  const walking = useViewer((s) => s.walkthroughMode)
  const touch = useCoarsePointer()
  useLocalArtifactStore()

  useEffect(() => {
    useScene.getState().unloadScene()
    applySceneGraphToEditor(graph)
    const releaseReadOnly = acquireSceneReadOnlyLease()
    // The viewer remembers its display between visits; a walk needs the whole building standing.
    const viewer = useViewer.getState()
    viewer.resetSelection()
    viewer.setCameraMode('perspective')
    viewer.setLevelMode('stacked')
    viewer.setWallMode('up')
    const stopSpatialSync = initSpatialGridSync()
    setLoaded(true)
    return () => {
      stopWalking()
      stopSpatialSync()
      releaseReadOnly()
      useScene.getState().unloadScene()
    }
  }, [graph])

  useEffect(() => {
    // Any site may embed a public link, so any may hear this. It says nothing about the project.
    if (sceneReady && window.parent !== window) window.parent.postMessage(READY_MESSAGE, '*')
  }, [sceneReady])

  const startWalking = () => {
    const viewer = useViewer.getState()
    viewer.setWalkthroughInputMode(touch ? 'touch' : 'desktop')
    // The browser grants a pointer lock only inside the click, with the walk already mounted.
    flushSync(() => viewer.setWalkthroughMode(true))
    if (!touch) requestWalkthroughPointerLock()
  }

  return (
    // A sideways swipe on the drone view would go back a page. The canvas takes the keyboard
    // while walking; a focus ring around the whole page says nothing.
    <div className="dark relative h-dvh w-screen touch-pan-y touch-pinch-zoom overflow-hidden bg-neutral-100 text-foreground [&_canvas]:outline-none">
      <ViewerErrorBoundary>
        {loaded && (
          <ViewerStage
            className="absolute inset-0"
            mode="3d"
            modes={THREE_D_ONLY}
            showCompass={false}
            showSwitcher={false}
          >
            <Viewer
              defaultRender={{ shading: 'rendered' }}
              onSceneReadyChange={setSceneReady}
              renderContext="viewer"
              sceneReadyKey={id}
              selectionManager="custom"
              useBvh={false}
            >
              <SceneEnvironment />
              <InteractiveSystem />
              <DroneCamera coveredHeight={barHeight} sceneReady={sceneReady} />
              <LiveWalkthroughController startInRoom suspendOnUnlock />
            </Viewer>
          </ViewerStage>
        )}
        {walking ? (
          <>
            <WalkHud />
            <WalkthroughTouchControls />
          </>
        ) : (
          <StartBar
            name={name}
            onHeightChange={setBarHeight}
            onStart={startWalking}
            ready={sceneReady}
            touch={touch}
          />
        )}
      </ViewerErrorBoundary>
    </div>
  )
}

function stopWalking() {
  if (document.pointerLockElement) document.exitPointerLock()
  useViewer.getState().setWalkthroughMode(false)
}

/**
 * Circles the whole building while nobody is walking, above the bottom `coveredHeight` pixels.
 * It takes no input.
 */
function DroneCamera({
  coveredHeight,
  sceneReady,
}: {
  coveredHeight: number
  sceneReady: boolean
}) {
  const camera = useThree((state) => state.camera) as PerspectiveCamera
  const aspect = useThree((state) => state.size.width / state.size.height)
  const covered = useThree((state) => Math.min(coveredHeight / state.size.height, MAX_COVERED))
  const walking = useViewer((s) => s.walkthroughMode)
  const reducedMotion = useReducedMotion()
  const orbitRef = useRef<Orbit | null>(null)
  const angleRef = useRef(ORBIT_OPENING_ANGLE)
  const circling = sceneReady && !walking && !reducedMotion

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new aspect needs a new fit
  useEffect(() => {
    if (walking) return
    const points = sceneReady ? visibleBuildingPoints() : []
    orbitRef.current = points.length > 0 ? orbitAround(points, camera, covered) : null
    placeOnOrbit(camera, orbitRef.current, angleRef.current)
    requestViewerFrame('share-drone')
  }, [aspect, camera, covered, sceneReady, walking])

  useEffect(() => (circling ? holdViewerFrames('share-drone') : undefined), [circling])

  useFrame((_, delta) => {
    if (!circling || !orbitRef.current) return
    const seconds = Math.min(delta, DRONE_MAX_STEP_SECONDS)
    angleRef.current = (angleRef.current + (seconds / DRONE_LAP_SECONDS) * TAU) % TAU
    placeOnOrbit(camera, orbitRef.current, angleRef.current)
  })

  return null
}

function placeOnOrbit(camera: PerspectiveCamera, orbit: Orbit | null, angle: number) {
  const { position, target } = orbit ? orbitPose(orbit, angle) : EMPTY_SCENE_POSE
  camera.position.set(...position)
  camera.lookAt(...target)
  camera.updateMatrixWorld()
}

function WalkHud() {
  const floorLabel = useFirstPersonHud((s) => s.floorLabel)
  const zoneLabel = useFirstPersonHud((s) => s.zoneLabel)
  const interact = useFirstPersonHud((s) => s.interact)
  const suspended = useViewer((s) => s.walkthroughSuspended)
  return (
    <WalkthroughHud
      floorLabel={floorLabel}
      interact={interact}
      onExit={stopWalking}
      suspended={suspended}
      zoneLabel={zoneLabel}
    />
  )
}

function StartBar({
  name,
  onHeightChange,
  onStart,
  ready,
  touch,
}: {
  name: string
  onHeightChange: (height: number) => void
  onStart: () => void
  ready: boolean
  touch: boolean
}) {
  const i18n = usePascalI18n()
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const bar = ref.current
    if (!bar) return
    const observer = new ResizeObserver(() => onHeightChange(bar.offsetHeight))
    observer.observe(bar)
    return () => observer.disconnect()
  }, [onHeightChange])

  return (
    <div className="absolute inset-x-0 bottom-0 z-30 flex justify-center p-3" ref={ref}>
      <div className="corner-smooth flex w-full max-w-2xl flex-col gap-2 rounded-2xl border border-border/40 bg-background/85 p-3 shadow-elevation-4 backdrop-blur-xl sm:flex-row sm:items-center sm:gap-4">
        <div className="min-w-0 flex-1 text-center sm:text-left">
          <h1 className="truncate font-semibold text-sm">{name}</h1>
          {/* A short frame keeps its height for the building. */}
          <p className="mt-0.5 text-muted-foreground text-xs leading-snug [@media(max-height:400px)]:hidden">
            {touch
              ? i18n._({
                  id: 'app.walkViewer.touchControls',
                  message:
                    'Drag on the left half of the screen to walk and on the right half to look around.',
                })
              : i18n._({
                  id: 'app.walkViewer.keyboardControls',
                  message:
                    'Walk with W A S D or the arrow keys, look with the mouse, hold Shift to run, press E to open a door and Esc to stop.',
                })}
          </p>
        </div>
        <button
          className="shrink-0 rounded-lg bg-primary px-5 py-2.5 font-medium text-primary-foreground text-sm transition-opacity hover:opacity-90 disabled:cursor-wait disabled:opacity-50"
          disabled={!ready}
          onClick={onStart}
          type="button"
        >
          {ready
            ? i18n._({ id: 'app.walkViewer.start', message: 'Start walking' })
            : i18n._({ id: 'app.walkViewer.loading', message: 'Loading the project…' })}
        </button>
      </div>
    </div>
  )
}

function useCoarsePointer(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const query = window.matchMedia(COARSE_POINTER)
      query.addEventListener('change', onChange)
      return () => query.removeEventListener('change', onChange)
    },
    () => window.matchMedia(COARSE_POINTER).matches,
    () => false,
  )
}
