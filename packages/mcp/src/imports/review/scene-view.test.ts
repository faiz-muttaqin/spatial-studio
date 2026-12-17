import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { inflateSync } from 'node:zlib'
import { chromiumFromEnv } from '@spatial-studio/scene-view'
import { type Bounds, glbBounds } from './admission'
import { drawPreview, PREVIEW_PX } from './preview'
import { sceneViewPreviewRenderer } from './scene-view'
import { cubeGlb } from './test-support/models'

// Drawn by the Chromium `view_scene` uses: CI's scene-view lane names one in PASCAL_VIEW_CHROMIUM,
// and a developer sets it (and builds the scene page) to run this. Skipped without it.
const chromium = chromiumFromEnv()
setDefaultTimeout(240_000)

/** RGB of every pixel of an 8-bit, non-interlaced RGB or RGBA PNG, row by row. */
function pixels(png: Uint8Array): {
  width: number
  height: number
  rgb: (x: number, y: number) => number[]
} {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  const width = view.getUint32(16)
  const height = view.getUint32(20)
  const channels = png[25] === 6 ? 4 : 3
  const idat: Uint8Array[] = []
  for (let at = 8; at < png.length; ) {
    const length = view.getUint32(at)
    const type = new TextDecoder().decode(png.subarray(at + 4, at + 8))
    if (type === 'IDAT') idat.push(png.subarray(at + 8, at + 8 + length))
    at += 12 + length
  }
  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * channels
  const out = new Uint8Array(height * stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!
    for (let i = 0; i < stride; i++) {
      const x = raw[y * (stride + 1) + 1 + i]!
      const a = i >= channels ? out[y * stride + i - channels]! : 0
      const b = y > 0 ? out[(y - 1) * stride + i]! : 0
      const c = i >= channels && y > 0 ? out[(y - 1) * stride + i - channels]! : 0
      const p = a + b - c
      const paeth =
        Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c)
          ? a
          : Math.abs(p - b) <= Math.abs(p - c)
            ? b
            : c
      const predicted = [0, a, b, (a + b) >> 1, paeth][filter]!
      out[y * stride + i] = (x + predicted) & 0xff
    }
  }
  return {
    width,
    height,
    rgb: (x, y) => [...out.subarray(y * stride + x * channels, y * stride + x * channels + 3)],
  }
}

describe.skipIf(!chromium)('previews in Chromium', () => {
  const renderer = sceneViewPreviewRenderer({ executablePath: chromium, timeoutMs: 200_000 })
  afterAll(() => renderer.close())

  test('an admitted model is drawn into a preview that shows it', async () => {
    const data = cubeGlb([0.8, 0.45, 0.6])
    const drawn = await drawPreview(
      renderer,
      {
        name: 'cube.glb',
        sha256: createHash('sha256').update(data).digest('hex'),
        data,
        bounds: glbBounds(data) as Bounds,
      },
      new AbortController().signal,
      200_000,
    )
    if (drawn.state !== 'ready') throw new Error(`${drawn.reason}: ${drawn.detail}`)
    const image = pixels(drawn.png)
    expect([image.width, image.height]).toEqual([PREVIEW_PX, PREVIEW_PX])
    // The model fills the middle of the frame, which therefore differs from its corner.
    const middle = image.rgb(PREVIEW_PX / 2, PREVIEW_PX / 2)
    const corner = image.rgb(4, 4)
    expect(Math.max(...middle.map((v, i) => Math.abs(v - corner[i]!)))).toBeGreaterThan(24)
  })
})
