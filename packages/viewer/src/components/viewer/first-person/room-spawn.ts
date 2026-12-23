import {
  type AnyNode,
  type AnyNodeId,
  polygonInteriorPoint,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import * as THREE from 'three'
import { acceleratedRaycast } from 'three-mesh-bvh'
import {
  FIRST_PERSON_SPAWN_EYE_HEIGHT,
  type FirstPersonColliderWorld,
  type FirstPersonSpawn,
} from './build-collider-world'

type Point = [number, number]
type Room = {
  polygon: Point[]
  holes: Point[][]
  level: THREE.Object3D
  area: number
  /** False for a plain zone, which may be a yard or a parking lot. */
  isRoom: boolean
}

const DOWN = new THREE.Vector3(0, -1, 0)
/** How far a floor finish may sit from its level's base and still be the room's floor. */
const FLOOR_ABOVE = 0.3
const FLOOR_BELOW = 0.5
/** Free space around the walker, at knee and chest height. */
const BODY_CLEARANCE = 0.45
const BODY_HEIGHTS = [0.4, 1.1]
const GRID_STEP = 0.5
const MAX_SPOTS_PER_ROOM = 200
const MAX_ROOMS = 8
const HEADINGS = 24
const MAX_VIEW = 15

/**
 * A start inside the building for a visitor who cannot pick one: the largest room on the ground
 * storey, on a spot clear of walls and furniture, facing the longest view. Null when the scene has
 * no room there, and the camera decides (`deriveFirstPersonSpawn`).
 */
export function deriveRoomSpawn(world: FirstPersonColliderWorld): FirstPersonSpawn | null {
  const rooms = groundRooms().slice(0, MAX_ROOMS)
  if (rooms.length === 0) return null

  // Double-sided, unlike the walking collider, so a spot inside something solid sees its shell.
  const material = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide })
  const probe = new THREE.Mesh(world.mesh.geometry, material)
  probe.raycast = acceleratedRaycast
  const raycaster = new THREE.Raycaster()
  const cast = (from: THREE.Vector3, direction: THREE.Vector3, far: number) => {
    raycaster.set(from, direction)
    raycaster.far = far
    return raycaster.intersectObject(probe, false)[0] ?? null
  }

  try {
    for (const room of rooms) {
      for (const point of roomSpots(room)) {
        const floor = clearFloor(toWorld(room, point), cast)
        if (floor) return spawnAt(floor, cast)
      }
    }
    const room = rooms[0]!
    return spawnAt(toWorld(room, polygonInteriorPoint(room)), cast)
  } finally {
    material.dispose()
  }
}

type Cast = (
  from: THREE.Vector3,
  direction: THREE.Vector3,
  far: number,
) => THREE.Intersection | null

/** Rooms on each building's ground storey, the largest first, then its plain zones. */
function groundRooms(): Room[] {
  const nodes = useScene.getState().nodes
  const levels = Object.values(nodes).filter(
    (node): node is Extract<AnyNode, { type: 'level' }> =>
      node.type === 'level' && node.visible !== false,
  )
  const ground = new Map<string | null, number>()
  for (const { parentId, level } of levels) {
    const current = ground.get(parentId)
    if (current === undefined || storeyRank(level) < storeyRank(current))
      ground.set(parentId, level)
  }

  const rooms: Room[] = []
  for (const level of levels) {
    if (level.level !== ground.get(level.parentId)) continue
    const object = sceneRegistry.nodes.get(level.id)
    if (!object) continue
    object.updateWorldMatrix(true, false)
    for (const id of level.children) {
      const zone = nodes[id as AnyNodeId]
      if (zone?.type !== 'zone' || zone.visible === false || zone.polygon.length < 3) continue
      const area =
        ringArea(zone.polygon) - zone.holes.reduce((sum, hole) => sum + ringArea(hole), 0)
      if (area <= 0) continue
      const isRoom = zone.spaceRole === 'room'
      rooms.push({ polygon: zone.polygon, holes: zone.holes, level: object, area, isRoom })
    }
  }
  return rooms.sort((a, b) => Number(b.isRoom) - Number(a.isRoom) || b.area - a.area)
}

/** The ground storey first, then the ones above it, then basements from the top down. */
function storeyRank(level: number): number {
  return level >= 0 ? level : 1000 - level
}

function ringArea(ring: Point[]): number {
  let sum = 0
  for (let i = 0; i < ring.length; i++) {
    const [ax, az] = ring[i]!
    const [bx, bz] = ring[(i + 1) % ring.length]!
    sum += ax * bz - bx * az
  }
  return Math.abs(sum) / 2
}

/** The room's middle, then a grid over it ordered by distance from that middle. */
function roomSpots(room: Room): Point[] {
  const middle = polygonInteriorPoint(room)
  const xs = room.polygon.map(([x]) => x)
  const zs = room.polygon.map(([, z]) => z)
  const minX = Math.min(...xs)
  const minZ = Math.min(...zs)
  const width = Math.max(...xs) - minX
  const depth = Math.max(...zs) - minZ
  // A hall gets a coarser grid, not a longer search.
  const step = Math.max(GRID_STEP, Math.sqrt((width * depth) / MAX_SPOTS_PER_ROOM))
  const spots: Point[] = []
  for (let x = minX + step / 2; x < minX + width; x += step) {
    for (let z = minZ + step / 2; z < minZ + depth; z += step) {
      const point: Point = [x, z]
      if (insideRing(point, room.polygon) && !room.holes.some((hole) => insideRing(point, hole)))
        spots.push(point)
    }
  }
  const distance = ([x, z]: Point) => Math.hypot(x - middle[0], z - middle[1])
  return [middle, ...spots.sort((a, b) => distance(a) - distance(b))]
}

function insideRing([x, z]: Point, ring: Point[]): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, az] = ring[i]!
    const [bx, bz] = ring[j]!
    if (az > z !== bz > z && x < ((bx - ax) * (z - az)) / (bz - az) + ax) inside = !inside
  }
  return inside
}

function toWorld(room: Room, [x, z]: Point): THREE.Vector3 {
  return new THREE.Vector3(x, 0, z).applyMatrix4(room.level.matrixWorld)
}

/** The floor point below `base` when a person can stand there, otherwise null. */
function clearFloor(base: THREE.Vector3, cast: Cast): THREE.Vector3 | null {
  const eye = base.clone().setY(base.y + FIRST_PERSON_SPAWN_EYE_HEIGHT)
  const hit = cast(eye, DOWN, FIRST_PERSON_SPAWN_EYE_HEIGHT + FLOOR_BELOW)
  if (!hit || hit.point.y > base.y + FLOOR_ABOVE) return null
  for (const height of BODY_HEIGHTS) {
    const from = hit.point.clone().setY(hit.point.y + height)
    let shell = 0
    for (let i = 0; i < 8; i++) {
      const direction = heading((i * Math.PI) / 4)
      const side = cast(from, direction, MAX_VIEW)
      if (!side) continue
      if (side.distance < BODY_CLEARANCE) return null
      if (side.face && side.face.normal.dot(direction) > 0) shell += 1
    }
    // The inside of a surface on every side: this is within a cabinet or a solid core.
    if (shell === 8) return null
  }
  return hit.point.clone()
}

function spawnAt(floor: THREE.Vector3, cast: Cast): FirstPersonSpawn {
  const at = (height: number) => floor.clone().setY(floor.y + height)
  const eye = at(FIRST_PERSON_SPAWN_EYE_HEIGHT)
  const body = BODY_HEIGHTS.map(at)
  const reach = (from: THREE.Vector3, direction: THREE.Vector3) =>
    cast(from, direction, MAX_VIEW)?.distance ?? MAX_VIEW
  // A long view, and a clear way towards it: over a sofa the view is long, but the first step stops.
  const views = Array.from({ length: HEADINGS }, (_, i) => {
    const direction = heading((i * 2 * Math.PI) / HEADINGS)
    return reach(eye, direction) + Math.min(...body.map((from) => reach(from, direction)))
  })
  // Weighted with its neighbours, so a slit past a door frame does not win over the open room.
  const openness = (i: number) =>
    views[(i + HEADINGS - 1) % HEADINGS]! + 2 * views[i]! + views[(i + 1) % HEADINGS]!
  let best = 0
  for (let i = 1; i < HEADINGS; i++) if (openness(i) > openness(best)) best = i
  return { position: [eye.x, eye.y, eye.z], yaw: (best * 2 * Math.PI) / HEADINGS }
}

/** The horizontal direction a walker with this yaw looks along. */
function heading(yaw: number): THREE.Vector3 {
  return new THREE.Vector3(-Math.sin(yaw), 0, -Math.cos(yaw))
}
