import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import room from './__fixtures__/room.json'
import { assetFile, assetTarget, browserEnv } from './chromium'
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

describe('asset requests', () => {
  test('a path with a bad percent escape names no file, instead of throwing', () => {
    expect(assetFile('/srv/assets', '/items/%zz/x.png')).toBeNull()
    expect(assetFile('/srv/assets', '/items/%E0%A4%A/x.png')).toBeNull()
  })

  test('a path stays inside the assets folder', () => {
    expect(assetFile('/srv/assets', '/items/door/model.glb')).toBe(
      '/srv/assets/items/door/model.glb',
    )
    expect(assetFile('/srv/assets', '/items/%2e%2e/%2e%2e/etc/passwd')).toBeNull()
    expect(assetFile('/srv/assets', '/../../etc/passwd')).toBeNull()
  })

  test('a request cannot move the fetch to another host', () => {
    const base = 'http://editor.internal:3000'
    expect(assetTarget(base, '/material/a.ktx2', '?v=1')).toBe(
      'http://editor.internal:3000/material/a.ktx2?v=1',
    )
    // A path that begins with two slashes is a path on the configured host, never a host.
    for (const pathname of [
      '//127.0.0.1:9/probe.png',
      '/.//127.0.0.1:9/probe.png',
      '//evil.test/x',
    ]) {
      const target = assetTarget(base, pathname, '')
      expect(target === null || new URL(target).origin === base).toBe(true)
      if (target) expect(new URL(target).hostname).toBe('editor.internal')
    }
    expect(assetTarget('not a url', '/x', '')).toBeNull()
  })
})

describe('browserEnv', () => {
  test('keeps what Chromium needs and drops the server secrets', () => {
    const env = browserEnv({
      PATH: '/usr/bin',
      HOME: '/tmp',
      LANG: 'C.UTF-8',
      PASCAL_MCP_HTTP_TOKEN: 'secret',
      PASCAL_ADMIN_PASSWORD: 'secret',
      NODE_OPTIONS: '--inspect',
    })
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/tmp', LANG: 'C.UTF-8' })
  })
})

describe('a renderer started with a stand-in browser', () => {
  /** A page folder the driver accepts, and a "browser" that records what it was given and quits. */
  async function standIn() {
    const dir = await mkdtemp(join(tmpdir(), 'scene-view-'))
    await writeFile(join(dir, 'index.html'), '<!doctype html>')
    const record = join(dir, 'env.txt')
    const binary = join(dir, 'browser.sh')
    await writeFile(binary, `#!/bin/sh\nenv > "${record}"\nexit 1\n`)
    await chmod(binary, 0o755)
    return { dir, record, binary }
  }

  const request = {
    scene,
    pose: { projection: 'perspective', position: [6, 5, 6], target: [0, 1, 0], fov: 45 },
    size: { w: 320, h: 200 },
  } as const

  test('the browser does not inherit the server environment', async () => {
    const { dir, record, binary } = await standIn()
    const before = process.env.PASCAL_MCP_HTTP_TOKEN
    process.env.PASCAL_MCP_HTTP_TOKEN = 'a-token-the-browser-must-not-see'
    const renderer = createChromiumSceneRenderer({ pageDir: dir, executablePath: binary })
    try {
      await refusal(renderer.render(request))
      const seen = await readFile(record, 'utf8')
      expect(seen).toContain('PATH=')
      expect(seen).not.toContain('PASCAL_MCP_HTTP_TOKEN')
      expect(seen).not.toContain('a-token-the-browser-must-not-see')
    } finally {
      if (before === undefined) delete process.env.PASCAL_MCP_HTTP_TOKEN
      else process.env.PASCAL_MCP_HTTP_TOKEN = before
      await renderer.close()
    }
  })

  test('requests past one running and one waiting are refused at once, view_busy', async () => {
    const { dir, binary } = await standIn()
    const renderer = createChromiumSceneRenderer({ pageDir: dir, executablePath: binary })
    try {
      const [first, second, third] = await Promise.allSettled([
        renderer.render(request),
        renderer.render(request),
        renderer.render(request),
      ])
      expect(third.status).toBe('rejected')
      expect((third as PromiseRejectedResult).reason.code).toBe('view_busy')
      // The two that were let in ran, and failed only because the stand-in is no browser.
      for (const settled of [first, second])
        expect((settled as PromiseRejectedResult).reason.code).toBe('view_unavailable')
      // The queue empties: a later request is let in again.
      expect((await refusal(renderer.render(request))).code).toBe('view_unavailable')
    } finally {
      await renderer.close()
    }
  })

  test('a request cancelled before its turn is dropped without starting the browser', async () => {
    const { dir, record, binary } = await standIn()
    const renderer = createChromiumSceneRenderer({ pageDir: dir, executablePath: binary })
    try {
      const controller = new AbortController()
      controller.abort()
      const error = await refusal(renderer.render(request, controller.signal))
      expect(error.message).toContain('cancelled')
      expect(existsSync(record)).toBe(false)
    } finally {
      await renderer.close()
    }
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

  test('a caller that leaves while the scene loads costs the page nothing', async () => {
    const patient = createChromiumSceneRenderer({ executablePath: chromium })
    try {
      const request = {
        scene,
        pose: { projection: 'perspective', position: [8, 6, 8], target: [0, 1, 0], fov: 45 },
        size: { w: 320, h: 200 },
      } as const
      const controller = new AbortController()
      const first = patient.render(request, controller.signal)
      // The page is ready and the scene is loading, which is where a client that gives up after
      // its own timeout leaves a cold start.
      while (!patient.warm()) await new Promise((resolve) => setTimeout(resolve, 20))
      controller.abort()
      const error = await refusal(first)
      expect(error.message).toContain('cancelled')
      // The page it warmed stays, and its picture is skipped; the next request waits for the
      // scene that was loading and draws on that page.
      expect(patient.warm()).toBe(true)
      const next = await patient.render(request)
      expect(pngSize(next.png)).toMatchObject({ width: 320, height: 200 })
      expect(patient.warm()).toBe(true)
    } finally {
      await patient.close()
    }
  }, 240_000)

  test('a picture that times out leaves nothing running and the renderer closes promptly', async () => {
    const slow = createChromiumSceneRenderer({ executablePath: chromium, timeoutMs: 300 })
    const error = await refusal(
      slow.render({
        scene,
        pose: { projection: 'perspective', position: [8, 6, 8], target: [0, 1, 0], fov: 45 },
        size: { w: 320, h: 200 },
      }),
    )
    expect(error.code).toBe('view_timeout')
    const closing = performance.now()
    await slow.close()
    expect(performance.now() - closing).toBeLessThan(20_000)
  }, 120_000)

  test('a view the page refuses leaves the renderer able to draw the next', async () => {
    // An interior view of a floor that is not in the scene: the page throws while it sets up.
    const broken = await renderer
      .render({
        scene,
        pose: { projection: 'perspective', position: [3, 3, 3], target: [0, 0, 0], fov: 45 },
        size: { w: 320, h: 200 },
        interior: { levelId: 'level_that_is_not_there' },
      })
      .then(
        () => null,
        (error) => error,
      )
    expect(broken).toBeInstanceOf(RenderUnavailableError)
    expect(broken.code).toBe('view_failed')
    const next = await renderer.render({
      scene,
      pose: { projection: 'perspective', position: [8, 6, 8], target: [0, 1, 0], fov: 45 },
      size: { w: 320, h: 200 },
    })
    expect(pngSize(next.png).width).toBe(320)
  }, 240_000)
})
