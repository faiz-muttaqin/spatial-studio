/**
 * Pixel dimensions of an embedded image, read from its header only: nothing is decoded, so a
 * 16,384² texture in a 1 MB file is measured without allocating it. Anything unrecognised or
 * truncated returns null and the caller refuses the file.
 */
export type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp'

export interface ImageSize {
  readonly width: number
  readonly height: number
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function png(b: Uint8Array): ImageSize | null {
  if (b.length < 24 || PNG_SIGNATURE.some((v, i) => b[i] !== v)) return null
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength)
  // The first chunk must be IHDR.
  if (v.getUint32(12) !== 0x49484452) return null
  return { width: v.getUint32(16), height: v.getUint32(20) }
}

function jpeg(b: Uint8Array): ImageSize | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength)
  let i = 2
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null
    let marker = b[i + 1] as number
    while (marker === 0xff && i + 2 < b.length) {
      i++
      marker = b[i + 1] as number
    }
    // Standalone markers carry no length.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2
      continue
    }
    const length = v.getUint16(i + 2)
    const isFrame =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isFrame) {
      if (length < 8 || i + 9 > b.length) return null
      return { height: v.getUint16(i + 5), width: v.getUint16(i + 7) }
    }
    if (length < 2) return null
    i += 2 + length
  }
  return null
}

function webp(b: Uint8Array): ImageSize | null {
  if (b.length < 30) return null
  const tag = (o: number) =>
    String.fromCharCode(b[o] as number, b[o + 1] as number, b[o + 2] as number, b[o + 3] as number)
  if (tag(0) !== 'RIFF' || tag(8) !== 'WEBP') return null
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength)
  const chunk = tag(12)
  if (chunk === 'VP8X') {
    const u24 = (o: number) =>
      (b[o] as number) | ((b[o + 1] as number) << 8) | ((b[o + 2] as number) << 16)
    return { width: u24(24) + 1, height: u24(27) + 1 }
  }
  if (chunk === 'VP8L') {
    if (b[20] !== 0x2f) return null
    const bits = v.getUint32(21, true)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8 ') {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null
    return { width: v.getUint16(26, true) & 0x3fff, height: v.getUint16(28, true) & 0x3fff }
  }
  return null
}

export function imageSize(mime: ImageMime, bytes: Uint8Array): ImageSize | null {
  const size = mime === 'image/png' ? png(bytes) : mime === 'image/jpeg' ? jpeg(bytes) : webp(bytes)
  return size && size.width > 0 && size.height > 0 ? size : null
}
