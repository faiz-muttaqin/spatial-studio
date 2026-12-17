import { createHash } from 'node:crypto'
import type { Bounds } from './admission'

/** A preview is square, this many pixels a side: the item library's picture size. */
export const PREVIEW_PX = 320
/** A preview that is not drawn within this long is recorded missing. */
export const DEFAULT_PREVIEW_TIMEOUT_MS = 60_000
/** A renderer's answer larger than this is not a preview of this size. */
export const MAX_PREVIEW_BYTES = 1024 * 1024

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

export interface PreviewModel {
  name: string
  sha256: string
  data: Uint8Array
  bounds: Bounds
}

/**
 * Draws one admitted model to a PNG of `PREVIEW_PX` square. It must stop work when `signal`
 * aborts; the caller also stops waiting at its own time limit, whether or not it does.
 */
export interface PreviewRenderer {
  render(model: PreviewModel, signal: AbortSignal): Promise<Uint8Array>
}

export const PREVIEW_MISSING = [
  'renderer_unavailable',
  'timeout',
  'render_failed',
  'cancelled',
] as const
export type PreviewMissing = (typeof PREVIEW_MISSING)[number]

export type DrawnPreview =
  | { state: 'ready'; png: Uint8Array; sha256: string }
  | { state: 'missing'; reason: PreviewMissing; detail: string }

export const NO_RENDERER_DETAIL =
  'the process running the import worker has no preview renderer, so no preview was drawn'

/** A renderer's message without absolute paths (a page folder, a browser binary), bounded. */
function plainDetail(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  const message = ((error as Error)?.message ?? String(error))
    .split('\n')[0]!
    .replace(/(^|[\s'"(=:])(?:[A-Za-z]:[\\/]|\/)[^\s'")]*/g, '$1<path>')
  return `${typeof code === 'string' ? `${code}: ` : ''}${message}`.slice(0, 300)
}

/** Whether `png` is a PNG of `PREVIEW_PX` square, by its signature and header. */
export function isPreviewPng(png: Uint8Array): boolean {
  if (png.byteLength < 24 || png.byteLength > MAX_PREVIEW_BYTES) return false
  if (!PNG_SIGNATURE.every((byte, i) => png[i] === byte)) return false
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  return view.getUint32(16) === PREVIEW_PX && view.getUint32(20) === PREVIEW_PX
}

/**
 * Draws one model, bounded in time: `timeoutMs`, or the attempt's `signal`, whichever comes first,
 * ends the wait and aborts the renderer. Never throws: a missing renderer, a timeout, a cancel, a
 * failure or an answer that is not a preview PNG is a missing preview with its reason.
 */
export async function drawPreview(
  renderer: PreviewRenderer | undefined,
  model: PreviewModel,
  signal: AbortSignal,
  timeoutMs: number = DEFAULT_PREVIEW_TIMEOUT_MS,
): Promise<DrawnPreview> {
  if (!renderer)
    return { state: 'missing', reason: 'renderer_unavailable', detail: NO_RENDERER_DETAIL }
  if (signal.aborted)
    return { state: 'missing', reason: 'cancelled', detail: 'the attempt was stopped' }
  const controller = new AbortController()
  let ended: 'timeout' | 'cancelled' | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const stopped = new Promise<null>((resolve) => {
    const stop = (why: 'timeout' | 'cancelled') => {
      ended ??= why
      controller.abort()
      resolve(null)
    }
    timer = setTimeout(() => stop('timeout'), timeoutMs)
    onAbort = () => stop('cancelled')
    signal.addEventListener('abort', onAbort, { once: true })
  })
  const cut = (why: 'timeout' | 'cancelled'): DrawnPreview =>
    why === 'timeout'
      ? { state: 'missing', reason: 'timeout', detail: `not drawn within ${timeoutMs} ms` }
      : { state: 'missing', reason: 'cancelled', detail: 'the attempt was stopped' }
  try {
    const png = await Promise.race([renderer.render(model, controller.signal), stopped])
    if (ended || !png) return cut(ended ?? 'timeout')
    if (!isPreviewPng(png))
      return {
        state: 'missing',
        reason: 'render_failed',
        detail: `the renderer did not answer with a ${PREVIEW_PX} × ${PREVIEW_PX} PNG of at most ${MAX_PREVIEW_BYTES} bytes`,
      }
    return { state: 'ready', png, sha256: createHash('sha256').update(png).digest('hex') }
  } catch (error) {
    if (ended) return cut(ended)
    return { state: 'missing', reason: 'render_failed', detail: plainDetail(error) }
  } finally {
    clearTimeout(timer)
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}
