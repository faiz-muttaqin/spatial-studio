import { afterAll, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import { WallNode, ZoneNode } from '@pascal-app/core/schema'
import {
  chromiumFromEnv,
  createChromiumSceneRenderer,
  type RenderRequest,
  RenderUnavailableError,
  type SceneRenderer,
} from '@spatial-studio/scene-view'
import { SceneBridge } from '../bridge/scene-bridge'
import { headlessSceneViews } from './headless-scene-views'
import { createTestSceneOperations } from './scene-lifecycle/test-utils'
import { registerViewScene } from './view-scene'

// view_scene on a server with no editor: a headless browser draws the session's own scene.

type Content = { type: string; text?: string; data?: string; mimeType?: string }

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])

/** A session with a 6 × 5 m room of four walls and a zone, and no project saved or open. */
async function session(renderer: SceneRenderer, maxPx?: number) {
  const bridge = new SceneBridge()
  bridge.setScene({}, [])
  bridge.loadDefault()
  const level = Object.values(bridge.getNodes()).find((node) => node.type === 'level')!
  for (const [start, end] of [
    [
      [2, 1],
      [8, 1],
    ],
    [
      [8, 1],
      [8, 6],
    ],
    [
      [8, 6],
      [2, 6],
    ],
    [
      [2, 6],
      [2, 1],
    ],
  ] as [number, number][][])
    bridge.createNode(WallNode.parse({ start, end }), level.id)
  const zone = ZoneNode.parse({
    name: 'Living room',
    polygon: [
      [2, 1],
      [8, 1],
      [8, 6],
      [2, 6],
    ],
  })
  bridge.createNode(zone, level.id)
  const { operations } = createTestSceneOperations({ bridge })
  const server = new McpServer({ name: 'view', version: '1' })
  registerViewScene(
    server,
    operations,
    headlessSceneViews({ renderer, scene: () => bridge.exportJSON(), maxPx }),
  )
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'view', version: '1' })
  await Promise.all([server.connect(a), client.connect(b)])
  return {
    bridge,
    levelId: level.id,
    zoneId: zone.id,
    call: async (args: Record<string, unknown>) => {
      const result = await client.callTool({ name: 'view_scene', arguments: args }, undefined, {
        timeout: 240_000,
      })
      return { isError: !!result.isError, content: result.content as Content[] }
    },
    close: async () => {
      await client.close()
      await server.close()
    },
  }
}

const json = (content: Content[]) =>
  JSON.parse(content.find((part) => part.type === 'text')!.text!) as Record<string, unknown>

function recordingRenderer(): SceneRenderer & {
  requests: RenderRequest[]
  signals: (AbortSignal | undefined)[]
} {
  const requests: RenderRequest[] = []
  const signals: (AbortSignal | undefined)[] = []
  return {
    requests,
    signals,
    render: async (request, signal) => {
      requests.push(request)
      signals.push(signal)
      const { sun, exposure } = request
      return { png: PNG, width: request.size.w, height: request.size.h, sun, exposure }
    },
    close: async () => {},
  }
}

describe('view_scene with a headless renderer', () => {
  test('draws the session scene as it stands, with no project open', async () => {
    const renderer = recordingRenderer()
    const view = await session(renderer)
    try {
      const { isError, content } = await view.call({ from: 'south-west', elevation: 30 })
      expect(isError).toBe(false)
      expect(content.find((part) => part.type === 'image')).toEqual({
        type: 'image',
        data: Buffer.from(PNG).toString('base64'),
        mimeType: 'image/png',
      })
      expect(json(content)).toMatchObject({ status: 'viewed', tab: 'headless-chromium' })
      const [request] = renderer.requests
      expect(request?.size).toEqual({ w: 1920, h: 1200 })
      // The scene is the session's own graph, read when the view is asked for.
      const walls = Object.values(request!.scene.nodes).filter(
        (node) => (node as { type: string }).type === 'wall',
      )
      expect(walls).toHaveLength(4)
      view.bridge.createNode(WallNode.parse({ start: [0, 0], end: [1, 0] }), view.levelId)
      await view.call({ from: 'south-west' })
      expect(
        Object.values(renderer.requests[1]!.scene.nodes).filter(
          (node) => (node as { type: string }).type === 'wall',
        ),
      ).toHaveLength(5)
    } finally {
      await view.close()
    }
  })

  test('the abort signal of the call reaches the renderer, so a cancelled call stops drawing', async () => {
    const renderer = recordingRenderer()
    const view = await session(renderer)
    try {
      await view.call({})
      expect(renderer.signals[0]).toBeInstanceOf(AbortSignal)
    } finally {
      await view.close()
    }
  })

  test('a room is looked at from inside, at eye height, cut at the floor core names', async () => {
    const renderer = recordingRenderer()
    const view = await session(renderer)
    try {
      const { isError } = await view.call({ interior: { zoneId: view.zoneId } })
      expect(isError).toBe(false)
      const [request] = renderer.requests
      expect(request?.interior).toEqual({ levelId: view.levelId, roomId: view.zoneId })
      expect(request?.pose.position[1]).toBe(1.6)
      expect(request?.pose.position[0]).toBeGreaterThan(2)
      expect(request?.pose.position[0]).toBeLessThan(8)
    } finally {
      await view.close()
    }
  })

  test('a long side past the host cap is drawn smaller and the answer reports the size it has', async () => {
    const renderer = recordingRenderer()
    const view = await session(renderer, 960)
    try {
      const { content } = await view.call({})
      expect(renderer.requests[0]?.size).toEqual({ w: 960, h: 600 })
      expect(json(content).size).toEqual({ width: 960, height: 600 })
    } finally {
      await view.close()
    }
  })

  test('the sun and exposure of a call reach the page, and its confirmation comes back', async () => {
    const renderer = recordingRenderer()
    const view = await session(renderer)
    try {
      const { isError, content } = await view.call({
        sun: { azimuth: 90, elevation: 12 },
        exposure: 1,
      })
      expect(isError).toBe(false)
      expect(renderer.requests[0]).toMatchObject({
        sun: { azimuth: 90, elevation: 12 },
        exposure: 1,
      })
      expect(json(content)).toMatchObject({ sun: { azimuth: 90, elevation: 12 }, exposure: 1 })
    } finally {
      await view.close()
    }
  })

  test('a browser that is missing or fails is refused with a code the agent can act on', async () => {
    const view = await session({
      render: async () => {
        throw new RenderUnavailableError('view_timeout', 'The picture was not ready in 120 s.')
      },
      close: async () => {},
    })
    try {
      const { isError, content } = await view.call({})
      expect(isError).toBe(true)
      expect(json(content)).toMatchObject({
        code: 'view_timeout',
        error: 'The picture was not ready in 120 s.',
      })
    } finally {
      await view.close()
    }
  })
})

// The drawing itself needs a Chromium: CI's lane for this package names the runner's Chrome in
// PASCAL_VIEW_CHROMIUM, and a developer sets it to run this. Without it the tests above still run.
const chromium = chromiumFromEnv()

describe.skipIf(!chromium)('view_scene in Chromium', () => {
  const renderer = createChromiumSceneRenderer({ executablePath: chromium })
  afterAll(() => renderer.close())

  test('returns a PNG of the room from outside and from inside the zone', async () => {
    const view = await session(renderer, 480)
    try {
      const outside = await view.call({ from: 'south-west', elevation: 35 })
      const inside = await view.call({ interior: { zoneId: view.zoneId } })
      for (const result of [outside, inside]) {
        expect(result.isError).toBe(false)
        const image = result.content.find((part) => part.type === 'image')!
        expect(image.mimeType).toBe('image/png')
        const png = Buffer.from(image.data!, 'base64')
        expect([...png.subarray(0, 8)]).toEqual([...PNG])
        expect(png.readUInt32BE(16)).toBe(480)
        expect(png.length).toBeGreaterThan(2_000)
      }
      expect(String(json(inside.content).note)).toContain('The eye stands inside Living room')
      expect(outside.content.find((part) => part.type === 'image')!.data).not.toBe(
        inside.content.find((part) => part.type === 'image')!.data,
      )
    } finally {
      await view.close()
    }
  }, 240_000)

  test('one view in two suns and two exposures gives different pictures, each confirmed', async () => {
    const view = await session(renderer, 480)
    const camera = { from: 'south-east', elevation: 35 }
    try {
      const pictures: string[] = []
      for (const light of [
        { sun: { azimuth: 90, elevation: 20 } },
        { sun: { azimuth: 225, elevation: 20 } },
        { timeOfDay: '12:00', exposure: -2 },
        { timeOfDay: '12:00', exposure: 2 },
      ]) {
        const result = await view.call({ ...camera, ...light })
        expect(result.isError).toBe(false)
        pictures.push(result.content.find((part) => part.type === 'image')!.data!)
      }
      expect(new Set(pictures).size).toBe(pictures.length)
    } finally {
      await view.close()
    }
  }, 240_000)
})
