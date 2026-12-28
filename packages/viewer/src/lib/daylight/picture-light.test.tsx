import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { useInteractive, useScene } from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import { Color } from 'three'
import { DaylightAtmosphere } from '../../components/viewer/daylight-atmosphere'
import { useSceneAtmosphere } from '../../components/viewer/scene-atmosphere'
import useViewer from '../../store/use-viewer'
import type { DaylightAtmosphereSource } from './look'
import { temporarilyLightForCapture } from './picture-light'
import { daylightRooms } from './rooms'
import { daylightUniforms } from './runtime'

let previous: ReturnType<typeof useViewer.getState>
let graph: ReturnType<typeof useScene.getState>
let interactive: ReturnType<typeof useInteractive.getState>
let spies: { mockRestore(): void }[]
const stubbed = [
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'IS_REACT_ACT_ENVIRONMENT',
] as const
let descriptors: (PropertyDescriptor | undefined)[]

beforeEach(() => {
  previous = useViewer.getState()
  graph = useScene.getState()
  interactive = useInteractive.getState()
  descriptors = stubbed.map((key) => Object.getOwnPropertyDescriptor(globalThis, key))
  Object.assign(globalThis, {
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  useScene.setState({ nodes: {}, rootNodeIds: [] })
  useViewer.setState({
    daylightSite: { northRotation: 0, lat: 48.86, lng: 2.35 },
    timeOfDay: 'midday',
    timeOfDayMinutes: null,
    skyLive: false,
    transparentBackground: false,
    weather: 'fair',
    pictureLight: null,
  })
  // A fixed reading of the light where the camera stands: exposure then depends on nothing else.
  spies = [
    spyOn(daylightRooms, 'isEnclosedAt').mockReturnValue({ room: -1, inside: false }),
    spyOn(daylightRooms, 'viewedMeter').mockReturnValue({
      sceneE: 1.6,
      roomsE: 0,
      illuminant: new Color(1, 1, 1),
    }),
  ]
})

afterEach(() => {
  for (const spy of spies) spy.mockRestore()
  for (const [index, key] of stubbed.entries()) {
    const descriptor = descriptors[index]
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
  useViewer.setState(previous, true)
  useScene.setState(graph, true)
  useInteractive.setState(interactive, true)
})

test('a view light changes only what it asks for, and puts the person’s light back', () => {
  useViewer.setState({ timeOfDay: 'golden', weather: 'cloudy', skyLive: true })
  const light = () => {
    const { timeOfDay, timeOfDayMinutes, skyLive, weather, pictureLight } = useViewer.getState()
    return { timeOfDay, timeOfDayMinutes, skyLive, weather, pictureLight }
  }
  const before = light()

  let restore = temporarilyLightForCapture({ exposure: 1 })
  expect(light()).toEqual({ ...before, pictureLight: { sun: null, exposure: 1 } })
  restore()
  expect(light()).toEqual(before)

  restore = temporarilyLightForCapture({ lighting: 'overcast', sun: { minutes: 450 } })
  expect(light()).toEqual({
    timeOfDay: 'midday',
    timeOfDayMinutes: 450,
    skyLive: false,
    weather: 'overcast',
    pictureLight: { sun: null, exposure: 0 },
  })
  restore()
  expect(light()).toEqual(before)

  restore = temporarilyLightForCapture({ sun: { azimuth: 90, elevation: 18 } })
  expect(light()).toEqual({
    ...before,
    pictureLight: { sun: { azimuth: 90, elevation: 18 }, exposure: 0 },
  })
  restore()
  expect(light()).toEqual(before)
})

test('a placed sun and an exposure reach the atmosphere within a frame', async () => {
  let source: DaylightAtmosphereSource | null = null
  function Probe() {
    source = useSceneAtmosphere() as DaylightAtmosphereSource | null
    return null
  }
  const renderer = await create(
    <>
      <DaylightAtmosphere />
      <Probe />
    </>,
  )
  try {
    await renderer.advanceFrames(200, 1 / 30)
    const metered = source!.exposure
    const own = source!.sunDirection.clone()

    // The plan's compass: east is +x, south is +z. The site's true north plays no part.
    const site = (northRotation: number) =>
      act(async () =>
        useViewer.setState({ daylightSite: { northRotation, lat: 48.86, lng: 2.35 } }),
      )
    let restore = () => {}
    const lit = (light: Parameters<typeof temporarilyLightForCapture>[0]) =>
      act(async () => {
        restore = temporarilyLightForCapture(light)
      })
    const unlit = () => act(async () => restore())
    await site(1)
    await lit({ sun: { azimuth: 90, elevation: 30 } })
    await renderer.advanceFrames(2, 1 / 1000)
    expect(source!.sunDirection.x).toBeCloseTo(Math.cos(Math.PI / 6), 5)
    expect(source!.sunDirection.y).toBeCloseTo(0.5, 5)
    expect(source!.sunDirection.z).toBeCloseTo(0, 5)
    expect(source!.elevation).toBe(30)
    await unlit()
    await lit({ sun: { azimuth: 180, elevation: 30 } })
    await renderer.advanceFrames(2, 1 / 1000)
    expect(source!.sunDirection.z).toBeCloseTo(Math.cos(Math.PI / 6), 5)
    await unlit()

    await site(0)
    await renderer.advanceFrames(200, 1 / 30)
    expect(source!.sunDirection.distanceTo(own)).toBeLessThan(1e-3)

    // Two stops over is four times the gain, at once; lamps and unlit surfaces brighten with it.
    await lit({ exposure: 2 })
    await renderer.advanceFrames(1, 1 / 1000)
    expect(source!.exposure / metered).toBeCloseTo(4, 2)
    expect(daylightUniforms.emitterExpInv.value * metered).toBeCloseTo(1, 2)
    await unlit()
    await renderer.advanceFrames(2, 1 / 30)
    expect(source!.exposure / metered).toBeCloseTo(1, 2)
  } finally {
    await renderer.unmount()
  }
})

test('the light a picture leaves behind goes at once, not eased into the next picture', async () => {
  // The reading follows the light, so a night picture exposes far above a day one.
  spies.push(
    spyOn(daylightRooms, 'meter').mockReturnValue(1.6),
    spyOn(daylightRooms, 'isEnclosedAt').mockImplementation(() => ({ room: -1, inside: false })),
  )
  ;(daylightRooms.viewedMeter as unknown as ReturnType<typeof spyOn>).mockImplementation(
    (_camera: unknown, sceneE: number) => ({
      sceneE,
      roomsE: 0,
      illuminant: new Color(1, 1, 1),
    }),
  )
  let source: DaylightAtmosphereSource | null = null
  function Probe() {
    source = useSceneAtmosphere() as DaylightAtmosphereSource | null
    return null
  }
  const renderer = await create(
    <>
      <DaylightAtmosphere />
      <Probe />
    </>,
  )
  try {
    await renderer.advanceFrames(200, 1 / 30)
    const day = source!.exposure

    let restore = () => {}
    await act(async () => {
      restore = temporarilyLightForCapture({ lighting: 'night' })
    })
    await renderer.advanceFrames(2, 1 / 1000)
    expect(source!.exposure / day).toBeGreaterThan(2)
    await act(async () => restore())
    await renderer.advanceFrames(2, 1 / 1000)
    expect(source!.exposure / day).toBeCloseTo(1, 2)
  } finally {
    await renderer.unmount()
  }
})
