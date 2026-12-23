import { sceneRegistry, useScene } from '@pascal-app/core'
import {
  type BatchedMesh,
  Box3,
  type InstancedMesh,
  Matrix4,
  type Mesh,
  type Object3D,
  type PerspectiveCamera,
  Vector3,
} from 'three'

// A three-quarter view from above, the default editor heading.
const OPENING_DIRECTION = new Vector3(1, 1, 1).normalize()
const OPENING_PADDING = 1.08
const MAX_SAMPLES_PER_MESH = 4000
const ORBIT_ANGLE_STEPS = 36
const ORBIT_RISE = OPENING_DIRECTION.y
const ORBIT_RUN = Math.hypot(OPENING_DIRECTION.x, OPENING_DIRECTION.z)

type Vec3 = [number, number, number]

/** A level circle around a building: how far away, and how far below it the picture is centred. */
export type Orbit = { center: Vec3; distance: number; drop: number }

/** Where the opening view stands on an orbit. */
export const ORBIT_OPENING_ANGLE = Math.atan2(OPENING_DIRECTION.x, OPENING_DIRECTION.z)

/** World-space points on every building as drawn now; empty before anything is. */
export function visibleBuildingPoints(): Vector3[] {
  const objects = Object.values(useScene.getState().nodes)
    .filter((node) => node.type === 'building')
    .map((node) => sceneRegistry.nodes.get(node.id))
    .filter((object) => object !== undefined)
  return visiblePoints(objects)
}

/**
 * World-space points on every visible mesh. Merged batches and instance sets
 * span many items, so their boxes are as loose as the plan is diagonal: sample
 * vertices (at most `MAX_SAMPLES_PER_MESH` per mesh) and each instance's box.
 */
function visiblePoints(objects: Object3D[]): Vector3[] {
  const points: Vector3[] = []
  const box = new Box3()
  const instanceMatrix = new Matrix4()
  const pushBox = (matrix: Matrix4) => {
    for (let i = 0; i < 8; i++) {
      points.push(
        new Vector3(
          i & 1 ? box.max.x : box.min.x,
          i & 2 ? box.max.y : box.min.y,
          i & 4 ? box.max.z : box.min.z,
        ).applyMatrix4(matrix),
      )
    }
  }
  for (const root of objects) {
    root.updateWorldMatrix(true, true)
    root.traverseVisible((child) => {
      const mesh = child as Mesh
      if (!mesh.isMesh) return
      if ((mesh as InstancedMesh).isInstancedMesh) {
        const instanced = mesh as InstancedMesh
        if (!instanced.geometry.boundingBox) instanced.geometry.computeBoundingBox()
        if (!instanced.geometry.boundingBox) return
        box.copy(instanced.geometry.boundingBox)
        for (let i = 0; i < instanced.count; i++) {
          instanced.getMatrixAt(i, instanceMatrix)
          pushBox(instanceMatrix.premultiply(mesh.matrixWorld))
        }
        return
      }
      if ((mesh as BatchedMesh).isBatchedMesh) {
        const batched = mesh as BatchedMesh
        for (let i = 0; i < batched.instanceCount; i++) {
          try {
            if (!batched.getVisibleAt(i)) continue
            if (!batched.getBoundingBoxAt(batched.getGeometryIdAt(i), box)) continue
            batched.getMatrixAt(i, instanceMatrix)
          } catch {
            continue // A deleted instance.
          }
          pushBox(instanceMatrix.premultiply(mesh.matrixWorld))
        }
        return
      }
      const position = mesh.geometry.getAttribute('position')
      if (!position) return
      const step = Math.max(1, Math.ceil(position.count / MAX_SAMPLES_PER_MESH))
      for (let i = 0; i < position.count; i += step) {
        points.push(new Vector3().fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld))
      }
    })
  }
  return points
}

/**
 * The closest camera, along the opening direction, that keeps every point in
 * view, aimed so the points sit centred on screen rather than their box.
 */
export function openingPose(
  points: Vector3[],
  camera: PerspectiveCamera,
): { position: Vec3; target: Vec3 } {
  const back = OPENING_DIRECTION
  const right = new Vector3(0, 1, 0).cross(back).normalize()
  const up = back.clone().cross(right)
  const tanV = Math.tan((camera.fov * Math.PI) / 360)
  const tanH = tanV * camera.aspect
  const center = new Box3().setFromPoints(points).getCenter(new Vector3())
  const offset = new Vector3()

  const fit = () => {
    let distance = 0
    for (const point of points) {
      offset.subVectors(point, center)
      const toward = offset.dot(back)
      distance = Math.max(
        distance,
        toward + Math.abs(offset.dot(right)) / tanH,
        toward + Math.abs(offset.dot(up)) / tanV,
      )
    }
    return distance
  }

  let distance = fit()
  for (let pass = 0; pass < 3; pass++) {
    let minX = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    for (const point of points) {
      offset.subVectors(point, center)
      const depth = Math.max(distance - offset.dot(back), 1e-3)
      const x = offset.dot(right) / (depth * tanH)
      const y = offset.dot(up) / (depth * tanV)
      minX = Math.min(minX, x)
      maxX = Math.max(maxX, x)
      minY = Math.min(minY, y)
      maxY = Math.max(maxY, y)
    }
    center
      .addScaledVector(right, ((minX + maxX) / 2) * distance * tanH)
      .addScaledVector(up, ((minY + maxY) / 2) * distance * tanV)
    distance = fit()
  }

  const position = center.clone().addScaledVector(back, distance * OPENING_PADDING)
  return { position: position.toArray(), target: center.toArray() }
}

/**
 * The closest circle around the points, at the opening view's height, that keeps all of them in
 * view from every side: a lap carries each point all the way round, so the upright cylinder
 * around them is what has to fit. `covered` is the share of the picture's height that something
 * hides at the bottom; the points stay above it.
 */
export function orbitAround(points: Vector3[], camera: PerspectiveCamera, covered = 0): Orbit {
  const center = new Box3().setFromPoints(points).getCenter(new Vector3())
  let radius = 0
  let halfHeight = 0
  for (const point of points) {
    radius = Math.max(radius, Math.hypot(point.x - center.x, point.z - center.z))
    halfHeight = Math.max(halfHeight, Math.abs(point.y - center.y))
  }
  const tanV = Math.tan((camera.fov * Math.PI) / 360)
  const tanH = tanV * camera.aspect
  let distance = 0
  for (let step = 0; step <= ORBIT_ANGLE_STEPS; step++) {
    const angle = (step / ORBIT_ANGLE_STEPS) * Math.PI
    const across = Math.sin(angle) * radius
    const near = Math.cos(angle) * radius
    for (const y of [-halfHeight, halfHeight]) {
      const toward = near * ORBIT_RUN + y * ORBIT_RISE
      const up = (y * ORBIT_RUN - near * ORBIT_RISE) / tanV
      distance = Math.max(
        distance,
        toward + across / tanH,
        (toward + up) / (1 - covered),
        (toward * (1 - 2 * covered) - up) / (1 - covered),
      )
    }
  }
  distance *= OPENING_PADDING
  return { center: center.toArray(), distance, drop: covered * distance * tanV }
}

/** Where the camera stands on the orbit and looks; `angle` turns about the vertical, in radians. */
export function orbitPose(orbit: Orbit, angle: number): { position: Vec3; target: Vec3 } {
  const { distance, drop } = orbit
  const x = Math.sin(angle)
  const z = Math.cos(angle)
  // Camera and target slide down the picture together, which lifts the building in it.
  const target: Vec3 = [
    orbit.center[0] + x * ORBIT_RISE * drop,
    orbit.center[1] - ORBIT_RUN * drop,
    orbit.center[2] + z * ORBIT_RISE * drop,
  ]
  const position: Vec3 = [
    target[0] + x * ORBIT_RUN * distance,
    target[1] + ORBIT_RISE * distance,
    target[2] + z * ORBIT_RUN * distance,
  ]
  return { position, target }
}
