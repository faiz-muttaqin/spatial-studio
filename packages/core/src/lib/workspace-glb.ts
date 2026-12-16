import { z } from 'zod'

export const MAX_ITEM_BYTES = 16 * 1024 * 1024

const embedded = z.object({ uri: z.never().optional() })
const document = z.object({
  asset: z.object({ version: z.literal('2.0') }),
  buffers: z.tuple([embedded.extend({ byteLength: z.number().int().positive() })]),
  images: z
    .array(
      embedded.extend({
        bufferView: z.number().int().nonnegative(),
        mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
      }),
    )
    .optional(),
  meshes: z
    .array(
      z.object({
        primitives: z
          .array(z.object({ attributes: z.object({ POSITION: z.number().int().nonnegative() }) }))
          .nonempty(),
      }),
    )
    .nonempty(),
  nodes: z.array(z.object({ mesh: z.number().int().nonnegative().optional() })).nonempty(),
  accessors: z.array(z.object({ count: z.number().int().positive().max(4_000_000) })).nonempty(),
  bufferViews: z
    .array(
      z.object({
        buffer: z.literal(0),
        byteOffset: z.number().int().nonnegative().default(0),
        byteLength: z.number().int().positive(),
      }),
    )
    .nonempty(),
})

// Check both before the browser resolves any resources and when publishing to the shared library.
export function isEmbeddedItemGlb(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 28 || bytes.byteLength > MAX_ITEM_BYTES) return false
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const uint = (offset: number) => view.getUint32(offset, true)
  const jsonEnd = 20 + uint(12)
  if (
    uint(0) !== 0x46546c67 ||
    uint(4) !== 2 ||
    uint(8) !== bytes.byteLength ||
    uint(16) !== 0x4e4f534a ||
    jsonEnd % 4 ||
    jsonEnd + 8 > bytes.byteLength ||
    uint(jsonEnd + 4) !== 0x004e4942 ||
    jsonEnd + 8 + uint(jsonEnd) !== bytes.byteLength
  )
    return false
  try {
    const model = document.parse(JSON.parse(new TextDecoder().decode(bytes.subarray(20, jsonEnd))))
    const length = model.buffers[0].byteLength
    return (
      length <= uint(jsonEnd) &&
      uint(jsonEnd) - length < 4 &&
      model.bufferViews.every((v) => v.byteOffset + v.byteLength <= length) &&
      model.nodes.some((n) => n.mesh !== undefined && n.mesh < model.meshes.length) &&
      model.meshes.every((m) =>
        m.primitives.every((p) => p.attributes.POSITION < model.accessors.length),
      )
    )
  } catch {
    return false
  }
}
