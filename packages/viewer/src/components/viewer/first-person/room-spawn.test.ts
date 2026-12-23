import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  LevelNode,
  nodeRegistry,
  sceneRegistry,
  useScene,
  ZoneNode,
} from '@pascal-app/core'
import { BoxGeometry, type BufferGeometry, Group, Mesh, MeshBasicMaterial } from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import type { FirstPersonColliderWorld } from './build-collider-world'
import { deriveRoomSpawn } from './room-spawn'

type Box = { size: [number, number, number]; at: [number, number, number] }
type Point = [number, number]

const FLOOR: Box = { size: [40, 0.1, 40], at: [0, -0.05, 0] }
const rect = (x: number, z: number, width: number, depth: number): Point[] => [
  [x, z],
  [x + width, z],
  [x + width, z + depth],
  [x, z + depth],
]

/** Walls around `rect`, 3 m tall. */
function walls(x: number, z: number, width: number, depth: number): Box[] {
  return [
    { size: [width, 3, 0.1], at: [x + width / 2, 1.5, z] },
    { size: [width, 3, 0.1], at: [x + width / 2, 1.5, z + depth] },
    { size: [0.1, 3, depth], at: [x, 1.5, z + depth / 2] },
    { size: [0.1, 3, depth], at: [x + width, 1.5, z + depth / 2] },
  ]
}

function world(boxes: Box[]): FirstPersonColliderWorld {
  const geometry = mergeGeometries(
    boxes.map(({ size, at }) => new BoxGeometry(...size).translate(...at) as BufferGeometry),
  )
  geometry.computeBoundingBox()
  const mesh = new Mesh(geometry, new MeshBasicMaterial())
  return { mesh, bounds: geometry.boundingBox!.clone(), dispose: () => geometry.dispose() }
}

function level(
  id: string,
  index: number,
  rooms: { polygon: Point[]; visible?: boolean; spaceRole?: 'room' | 'generic' }[],
  at: [number, number, number] = [0, 0, 0],
) {
  const zones = rooms.map(({ polygon, visible = true, spaceRole = 'room' }, i) =>
    ZoneNode.parse({
      id: `zone_${id}_${i}`,
      name: `Room ${i}`,
      parentId: `level_${id}`,
      polygon,
      spaceRole,
      visible,
    }),
  )
  const node = LevelNode.parse({
    id: `level_${id}`,
    parentId: 'building_test',
    level: index,
    children: zones.map((zone) => zone.id),
  })
  const object = new Group()
  object.position.set(...at)
  sceneRegistry.nodes.set(node.id, object)
  return [node, ...zones] as AnyNode[]
}

function setNodes(nodes: AnyNode[]) {
  useScene.setState({ nodes: Object.fromEntries(nodes.map((node) => [node.id, node])) } as never)
}

const reset = () => {
  sceneRegistry.clear()
  nodeRegistry._reset()
  useScene.setState({ nodes: {}, rootNodeIds: [] } as never)
}
beforeEach(reset)
afterEach(reset)

test('starts in the middle of the largest ground-storey room, at eye height under the roof', () => {
  setNodes([
    ...level('ground', 0, [{ polygon: rect(0, 0, 2, 2) }, { polygon: rect(4, 0, 6, 4) }]),
    ...level('upper', 1, [{ polygon: rect(0, 0, 10, 10) }], [0, 3, 0]),
  ])
  const roof: Box = { size: [12, 0.2, 12], at: [5, 6, 5] }
  const spawn = deriveRoomSpawn(world([FLOOR, roof, ...walls(4, 0, 6, 4)]))!
  expect(spawn.position[0]).toBeGreaterThan(4.4)
  expect(spawn.position[0]).toBeLessThan(9.6)
  expect(spawn.position[2]).toBeGreaterThan(0.4)
  expect(spawn.position[2]).toBeLessThan(3.6)
  expect(spawn.position[1]).toBeCloseTo(1.65)
})

test('faces along the room, not into the nearest wall', () => {
  setNodes(level('ground', 0, [{ polygon: rect(0, 0, 10, 3) }]))
  const { yaw } = deriveRoomSpawn(world([FLOOR, ...walls(0, 0, 10, 3)]))!
  // The room runs along x, so the walker looks along -x or +x.
  expect(Math.abs(Math.sin(yaw))).toBeGreaterThan(0.9)
})

test('faces the way that can be walked when furniture blocks the other', () => {
  setNodes(level('ground', 0, [{ polygon: rect(-5, -1.5, 10, 3) }]))
  for (const side of [-1, 1]) {
    const sofa: Box = { size: [1, 0.8, 2.9], at: [side * 1.5, 0.4, 0] }
    const { yaw } = deriveRoomSpawn(world([FLOOR, ...walls(-5, -1.5, 10, 3), sofa]))!
    expect(Math.sign(-Math.sin(yaw))).toBe(-side)
  }
})

test('steps aside from a table, and out of a closed cabinet', () => {
  setNodes(level('ground', 0, [{ polygon: rect(-3, -3, 6, 6) }]))
  for (const obstacle of [
    { size: [1.6, 0.75, 1.6], at: [0, 0.375, 0] },
    { size: [1.2, 2.6, 1.2], at: [0, 1.3, 0] },
  ] satisfies Box[]) {
    const spawn = deriveRoomSpawn(world([FLOOR, ...walls(-3, -3, 6, 6), obstacle]))!
    const [x, y, z] = spawn.position
    expect(y).toBeCloseTo(1.65)
    expect(Math.max(Math.abs(x), Math.abs(z))).toBeGreaterThan(obstacle.size[0] / 2)
    expect(Math.max(Math.abs(x), Math.abs(z))).toBeLessThan(3)
  }
})

test('follows a moved level, and a raised building still counts as the ground storey', () => {
  setNodes(level('ground', 0, [{ polygon: rect(-2, -2, 4, 4) }], [10, 1.2, -5]))
  const slab: Box = { size: [6, 0.2, 6], at: [10, 1.1, -5] }
  const [x, y, z] = deriveRoomSpawn(world([FLOOR, slab]))!.position
  expect(x).toBeCloseTo(10)
  expect(y).toBeCloseTo(1.2 + 1.65)
  expect(z).toBeCloseTo(-5)
})

test('a building without storey 0 starts on the first storey above ground, before a basement', () => {
  setNodes([
    ...level('basement', -1, [{ polygon: rect(-9, -9, 18, 18) }], [0, -3, 0]),
    ...level('first', 1, [{ polygon: rect(-2, -2, 4, 4) }]),
  ])
  expect(deriveRoomSpawn(world([FLOOR]))!.position[1]).toBeCloseTo(1.65)
})

test('leaves a scene with no visible room to the camera', () => {
  setNodes(level('ground', 0, [{ polygon: rect(0, 0, 4, 4), visible: false }]))
  expect(deriveRoomSpawn(world([FLOOR]))).toBeNull()
})

test('a room with no clear spot still starts inside it', () => {
  setNodes(level('ground', 0, [{ polygon: rect(0, 0, 0.6, 0.6) }]))
  const [x, , z] = deriveRoomSpawn(world([FLOOR, ...walls(0, 0, 0.6, 0.6)]))!.position
  expect(x).toBeCloseTo(0.3)
  expect(z).toBeCloseTo(0.3)
})

test('starts in a room, not in a larger yard zoned beside it', () => {
  const yard = { polygon: rect(-18, 6, 36, 12), spaceRole: 'generic' as const }
  setNodes(level('ground', 0, [yard, { polygon: rect(-4, -4, 8, 6) }]))
  const spawn = deriveRoomSpawn(world([FLOOR, ...walls(-4, -4, 8, 6)]))!
  expect(spawn.position[2]).toBeGreaterThan(-4)
  expect(spawn.position[2]).toBeLessThan(2)
})

test('starts in a zone when the project marks no rooms', () => {
  setNodes(level('ground', 0, [{ polygon: rect(-4, -4, 8, 6), spaceRole: 'generic' }]))
  expect(deriveRoomSpawn(world([FLOOR, ...walls(-4, -4, 8, 6)]))).not.toBeNull()
})
