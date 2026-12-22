'use client'

import {
  acquireSceneReadOnlyLease,
  initSpatialGridSync,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import { applySceneGraphToEditor, type SceneGraph } from '@pascal-app/editor'
import {
  InteractiveSystem,
  LiveWalkthroughController,
  requestViewerFrame,
  SceneEnvironment,
  useFirstPersonHud,
  useViewer,
  Viewer,
} from '@pascal-app/viewer'
import { ViewerStage, WalkthroughHud, WalkthroughTouchControls } from '@pascal-app/viewer/ui'
import { useThree } from '@react-three/fiber'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import type { PerspectiveCamera } from 'three'
import { ViewerErrorBoundary } from '@/components/viewer-error-boundary'
import { useLocalArtifactStore } from '@/lib/local-artifact-store'
import { openingPose, visibleBuildingPoints } from '@/lib/opening-view'
import { requestWalkthroughPointerLock } from '@/lib/walkthrough-pointer-lock'

const THREE_D_ONLY = ['3d'] as const
const COARSE_POINTER = '(pointer: coarse)'

/**
 * A walk-only shared project, for `/embed/<id>`: a still picture of the building until the
 * visitor starts walking, and nothing else that moves the view. There is no orbit camera,
 * selection or plan here, and the scene is read-only in the page as it is on the server.
 */
export function WalkViewer({ id, name, graph }: { id: string; name: string; graph: SceneGraph }) {
  const [loaded, setLoaded] = useState(false)
  const [sceneReady, setSceneReady] = useState(false)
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

  const startWalking = () => {
    const viewer = useViewer.getState()
    viewer.setWalkthroughInputMode(touch ? 'touch' : 'desktop')
    // The browser grants a pointer lock only inside the click, with the walk already mounted.
    flushSync(() => viewer.setWalkthroughMode(true))
    if (!touch) requestWalkthroughPointerLock()
  }

  return (
    // A sideways swipe on the still picture would go back a page. The canvas takes the keyboard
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
              <StillCamera sceneReady={sceneReady} />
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
          <StartCard name={name} onStart={startWalking} ready={sceneReady} touch={touch} />
        )}
      </ViewerErrorBoundary>
    </div>
  )
}

function stopWalking() {
  if (document.pointerLockElement) document.exitPointerLock()
  useViewer.getState().setWalkthroughMode(false)
}

/** Frames the whole building while nobody is walking. It takes no input. */
function StillCamera({ sceneReady }: { sceneReady: boolean }) {
  const camera = useThree((state) => state.camera) as PerspectiveCamera
  const aspect = useThree((state) => state.size.width / state.size.height)
  const walking = useViewer((s) => s.walkthroughMode)

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new aspect needs a new fit
  useEffect(() => {
    if (walking) return
    const points = sceneReady ? visibleBuildingPoints() : []
    const pose = points.length > 0 ? openingPose(points, camera) : null
    camera.position.set(...(pose?.position ?? [30, 30, 30]))
    camera.lookAt(...(pose?.target ?? [0, 0, 0]))
    camera.updateMatrixWorld()
    requestViewerFrame('walk-still')
  }, [aspect, camera, sceneReady, walking])

  return null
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

function StartCard({
  name,
  onStart,
  ready,
  touch,
}: {
  name: string
  onStart: () => void
  ready: boolean
  touch: boolean
}) {
  const i18n = usePascalI18n()
  return (
    <div className="absolute inset-0 z-30 flex items-center justify-center bg-black/35 p-4">
      <div className="corner-smooth w-full max-w-sm rounded-2xl border border-border/40 bg-background/95 p-6 text-center shadow-elevation-4 backdrop-blur-xl">
        <h1 className="break-words font-semibold text-lg">{name}</h1>
        <p className="mt-1 text-muted-foreground text-sm">
          {i18n._({
            id: 'app.walkViewer.viewOnly',
            message: 'View only. Look around by walking through the project.',
          })}
        </p>
        <button
          className="mt-5 w-full rounded-lg bg-primary px-4 py-2.5 font-medium text-primary-foreground text-sm transition-opacity hover:opacity-90 disabled:cursor-wait disabled:opacity-50"
          disabled={!ready}
          onClick={onStart}
          type="button"
        >
          {ready
            ? i18n._({ id: 'app.walkViewer.start', message: 'Start walking' })
            : i18n._({ id: 'app.walkViewer.loading', message: 'Loading the project…' })}
        </button>
        <p className="mt-4 text-muted-foreground text-xs leading-relaxed">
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
