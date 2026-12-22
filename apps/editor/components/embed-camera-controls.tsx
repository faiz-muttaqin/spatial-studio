'use client'

import { type CameraControlFrameEvent, emitter } from '@pascal-app/core'
import { frameViewerCamera, useViewerCameraNavigationSync } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { CameraControls, CameraControlsImpl } from '@react-three/drei'
import { useThree } from '@react-three/fiber'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { Box3, type PerspectiveCamera } from 'three'
import { openingPose, visibleBuildingPoints } from '@/lib/opening-view'

const { ACTION } = CameraControlsImpl

/**
 * The embed's orbit camera. With `selectable` (the Preview chrome) the left
 * button belongs to selection and hover, as in Preview: right rotates, middle or
 * Space + left pans. Without it nothing is selectable, so the left button rotates.
 *
 * It opens on the whole building once the scene is ready, not on the site's
 * saved view: that is the author's last editing angle, not a first impression.
 */
export function EmbedCameraControls({
  sceneReady,
  selectable = true,
}: {
  sceneReady: boolean
  selectable?: boolean
}) {
  const controls = useRef<CameraControlsImpl>(null!)
  const cameraMode = useViewer((s) => s.cameraMode)
  const walkthroughMode = useViewer((s) => s.walkthroughMode)
  const opened = useRef(false)
  const camera = useThree((state) => state.camera)
  const publishNavigationPose = useViewerCameraNavigationSync(controls)

  const wheel = cameraMode === 'orthographic' ? ACTION.ZOOM : ACTION.DOLLY
  const mouseButtons = useMemo(
    () => ({
      left: selectable ? ACTION.NONE : ACTION.ROTATE,
      middle: ACTION.SCREEN_PAN,
      right: selectable ? ACTION.ROTATE : ACTION.SCREEN_PAN,
      wheel,
    }),
    [selectable, wheel],
  )

  const touches = useMemo(
    () => ({
      one: ACTION.TOUCH_ROTATE,
      three: ACTION.TOUCH_ROTATE,
      two: cameraMode === 'orthographic' ? ACTION.TOUCH_ZOOM_TRUCK : ACTION.TOUCH_DOLLY_TRUCK,
    }),
    [cameraMode],
  )

  // A default pose until the scene is ready, then an instant cut to the fitted view.
  useEffect(() => {
    controls.current?.setLookAt(30, 30, 30, 0, 0, 0, false)
  }, [])

  useEffect(() => {
    const control = controls.current
    if (!control || !sceneReady || opened.current) return
    opened.current = true
    const points = visibleBuildingPoints()
    if (points.length === 0) return
    if ((camera as PerspectiveCamera).isPerspectiveCamera) {
      const pose = openingPose(points, camera as PerspectiveCamera)
      control.setLookAt(...pose.position, ...pose.target, false)
      return
    }
    const bounds = new Box3().setFromPoints(points)
    frameViewerCamera(control, camera, {
      bounds: { min: bounds.min.toArray(), max: bounds.max.toArray() },
    })
  }, [sceneReady, camera])

  // The header's breadcrumb and floor list frame what they select.
  useEffect(() => {
    const onFrame = (event: CameraControlFrameEvent) => {
      const control = controls.current
      if (!control) return
      frameViewerCamera(control, camera, event)
    }
    emitter.on('camera-controls:frame', onFrame)
    return () => emitter.off('camera-controls:frame', onFrame)
  }, [camera])

  // The controls bar's top view and quarter turns.
  useEffect(() => {
    const quarterTurn = (direction: 1 | -1) => {
      const control = controls.current
      if (!control) return
      const rounded = Math.round(control.azimuthAngle / (Math.PI / 2)) * (Math.PI / 2)
      control.rotateTo(rounded + (direction * Math.PI) / 2, control.polarAngle, true)
    }
    const handleTopView = () => {
      const control = controls.current
      if (!control) return
      control.rotatePolarTo(control.polarAngle < 0.1 ? Math.PI / 4 : 0, true)
    }
    const handleOrbitCW = () => quarterTurn(-1)
    const handleOrbitCCW = () => quarterTurn(1)

    emitter.on('camera-controls:top-view', handleTopView)
    emitter.on('camera-controls:orbit-cw', handleOrbitCW)
    emitter.on('camera-controls:orbit-ccw', handleOrbitCCW)
    return () => {
      emitter.off('camera-controls:top-view', handleTopView)
      emitter.off('camera-controls:orbit-cw', handleOrbitCW)
      emitter.off('camera-controls:orbit-ccw', handleOrbitCCW)
    }
  }, [])

  // Space + left pans, as in the editor, while the left button otherwise selects.
  useEffect(() => {
    if (!selectable) return
    const setLeft = (space: boolean) => {
      if (!controls.current) return
      controls.current.mouseButtons.left = space ? ACTION.SCREEN_PAN : ACTION.NONE
      document.body.style.cursor = space ? 'grab' : ''
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code === 'Space') setLeft(true)
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') setLeft(false)
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('keyup', onKeyUp)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('keyup', onKeyUp)
      if (document.body.style.cursor === 'grab') document.body.style.cursor = ''
    }
  }, [selectable])

  const onTransitionStart = useCallback(() => {
    useViewer.getState().setCameraDragging(true)
  }, [])

  const onRest = useCallback(() => {
    useViewer.getState().setCameraDragging(false)
  }, [])

  if (walkthroughMode) return null

  return (
    <CameraControls
      makeDefault
      maxDistance={100}
      maxPolarAngle={Math.PI / 2 - 0.1}
      minDistance={5}
      minPolarAngle={0}
      mouseButtons={mouseButtons}
      onRest={onRest}
      onSleep={onRest}
      onTransitionStart={onTransitionStart}
      onUpdate={publishNavigationPose}
      ref={controls}
      restThreshold={0.01}
      touches={touches}
    />
  )
}
