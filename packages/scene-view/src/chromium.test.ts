import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import room from './__fixtures__/room.json'
import { chromiumFromEnv, createChromiumSceneRenderer, RenderUnavailableError } from './index'

// The drawing tests need a Chromium: CI's viewer lane names the runner's Chrome in
// PASCAL_VIEW_CHROMIUM, and a developer sets it to run them. Without it they are skipped, and the
// refusals below still run.
const chromium = chromiumFromEnv()

const scene = room as unknown as Parameters<
  ReturnType<typeof createChromiumSceneRenderer>['render']
>[0]['scene']

const level = Object.values(scene.nodes).find((node) => (node as { type: string }).type === 'level')
const levelId = (level as { id: string }).id

function pngSize(png: Uint8Array) {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  return {
    signature: Array.from(png.subarray(0, 8)),
    width: view.getUint32(16),
    height: view.getUint32(20),
  }
}

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10]

async function refusal(promise: Promise<unknown>): Promise<RenderUnavailableError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(RenderUnavailableError)
    return error as RenderUnavailableError
  }
  throw new Error('Expected a refusal')
}

describe('createChromiumSceneRenderer refusals', () => {
  const request = {
    scene,
    pose: { projection: 'perspective', position: [6, 5, 6], target: [0, 1, 0], fov: 45 },
    size: { w: 320, h: 200 },
  } as const

  test('a page that was never built says so, with the code a host reports', async () => {
    const renderer = createChromiumSceneRenderer({
      pageDir: await mkdtemp(join(tmpdir(), 'page-')),
    })
    const error = await refusal(renderer.render(request))
    expect(error.code).toBe('view_unavailable')
    expect(error.message).toContain('not built')
    await renderer.close()
  })

  test('a browser that cannot start says which setting names it', async () => {
    const renderer = createChromiumSceneRenderer({ executablePath: '/nowhere/chromium' })
    const error = await refusal(renderer.render(request))
    expect(error.code).toBe('view_unavailable')
    expect(error.message).toContain('PASCAL_VIEW_CHROMIUM')
    await renderer.close()
  })
})

describe.skipIf(!chromium)('createChromiumSceneRenderer in Chromium', () => {
  const renderer = createChromiumSceneRenderer({ executablePath: chromium })
  afterAll(() => renderer.close())

  test('draws the scene from outside and from inside a floor, at the size asked for', async () => {
    const outside = await renderer.render({
      scene,
      pose: { projection: 'perspective', position: [8, 6, 8], target: [0, 1, 0], fov: 45 },
      size: { w: 480, h: 300 },
    })
    expect(pngSize(outside.png)).toEqual({ signature: PNG_SIGNATURE, width: 480, height: 300 })
    expect([outside.width, outside.height]).toEqual([480, 300])

    // The eye stands in the room, at a person's height, with the floor cut below.
    const inside = await renderer.render({
      scene,
      pose: { projection: 'perspective', position: [-2.5, 1.6, 2], target: [1, 1, -1], fov: 75 },
      size: { w: 480, h: 300 },
      interior: { levelId },
    })
    expect(pngSize(inside.png)).toEqual({ signature: PNG_SIGNATURE, width: 480, height: 300 })
    expect(Buffer.from(inside.png).equals(Buffer.from(outside.png))).toBe(false)
    // A picture of something, not one flat colour: PNG compresses a flat field to a few hundred bytes.
    expect(inside.png.length).toBeGreaterThan(2_000)
    expect(outside.png.length).toBeGreaterThan(2_000)
  }, 240_000)

  test('a request for an orthographic view and another light is drawn', async () => {
    const plan = await renderer.render({
      scene,
      pose: {
        projection: 'orthographic',
        position: [0, 20, 0.01],
        target: [0, 0, 0],
        viewWidth: 9,
      },
      size: { w: 320, h: 200 },
      lighting: 'night',
    })
    expect(pngSize(plan.png)).toMatchObject({ width: 320, height: 200 })
  }, 240_000)

  test('a scene that cannot be drawn leaves the renderer able to draw the next', async () => {
    const broken = await renderer
      .render({
        scene: { nodes: { x: { type: 'wall' } }, rootNodeIds: ['x'] },
        pose: { projection: 'perspective', position: [3, 3, 3], target: [0, 0, 0], fov: 45 },
        size: { w: 320, h: 200 },
      })
      .then(
        () => null,
        (error) => error,
      )
    expect(broken).toBeInstanceOf(Error)
    const next = await renderer.render({
      scene,
      pose: { projection: 'perspective', position: [8, 6, 8], target: [0, 1, 0], fov: 45 },
      size: { w: 320, h: 200 },
    })
    expect(pngSize(next.png).width).toBe(320)
  }, 240_000)
})
