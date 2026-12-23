import { describe, expect, test } from 'bun:test'
import { PerspectiveCamera, Vector3 } from 'three'
import { ORBIT_OPENING_ANGLE, openingPose, orbitAround, orbitPose } from './opening-view'

/** The corners of a box standing on the ground, off centre and longer than it is deep. */
function house(width: number, height: number, depth: number): Vector3[] {
  return [0, 1, 2, 3, 4, 5, 6, 7].map(
    (i) => new Vector3(7 + (i & 1 ? width : 0), i & 2 ? height : 0, -4 + (i & 4 ? depth : 0)),
  )
}

/** The part of the picture the points reach on a lap: 1 is an edge, 0 the middle. */
function lapExtent(points: Vector3[], aspect: number, covered: number) {
  const camera = new PerspectiveCamera(50, aspect, 0.1, 6000)
  const orbit = orbitAround(points, camera, covered)
  const extent = { side: 0, top: -1, bottom: 1 }
  for (let degrees = 0; degrees < 360; degrees += 3) {
    const pose = orbitPose(orbit, (degrees * Math.PI) / 180)
    camera.position.set(...pose.position)
    camera.lookAt(...pose.target)
    camera.updateMatrixWorld()
    for (const point of points) {
      const { x, y, z } = point.clone().project(camera)
      if (z >= 1) throw new Error('a point is behind the camera')
      extent.side = Math.max(extent.side, Math.abs(x))
      extent.top = Math.max(extent.top, y)
      extent.bottom = Math.min(extent.bottom, y)
    }
  }
  return extent
}

describe('orbitAround', () => {
  test.each([
    ['a house on a wide screen', house(12, 3, 7), 16 / 9, 0],
    ['a house on a wide screen, above a bar', house(12, 3, 7), 16 / 9, 0.15],
    ['a house in a small frame, above a bar', house(12, 3, 7), 8 / 5, 0.35],
    ['a house on a phone held upright, above a bar', house(12, 3, 7), 9 / 20, 0.2],
    ['a tower, above a bar', house(10, 60, 10), 16 / 9, 0.15],
    ['a long flat hall, above a bar', house(90, 5, 15), 1, 0.15],
  ])(
    'keeps %s in view from every side, without wasting the picture',
    (_, points, aspect, covered) => {
      const { side, top, bottom } = lapExtent(points, aspect, covered)
      const floor = 2 * covered - 1
      expect(side).toBeLessThan(1)
      expect(top).toBeLessThan(1)
      expect(bottom).toBeGreaterThan(floor)
      expect(Math.max(side, (top - bottom) / (1 - floor))).toBeGreaterThan(0.65)
    },
  )

  test('starts on the side the opening view shows, at its height', () => {
    const points = house(12, 3, 7)
    const camera = new PerspectiveCamera(50, 1.6, 0.1, 6000)
    const orbit = orbitAround(points, camera)
    const opening = openingPose(points, camera)
    const direction = (from: Vector3, to: Vector3) => from.clone().sub(to).normalize()
    const onOrbit = orbitPose(orbit, ORBIT_OPENING_ANGLE)
    expect(
      direction(new Vector3(...onOrbit.position), new Vector3(...onOrbit.target)).distanceTo(
        direction(new Vector3(...opening.position), new Vector3(...opening.target)),
      ),
    ).toBeLessThan(1e-6)
  })
})
