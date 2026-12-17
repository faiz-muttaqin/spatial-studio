/**
 * A manifest path is relative, forward-slash, NFC-normalised, and cannot leave the input root
 * (contract §4). Whether a file on disk is a symlink is a filesystem fact checked by the adapter.
 */
export type PathProblem =
  | 'empty'
  | 'too_long'
  | 'absolute'
  | 'drive_prefix'
  | 'backslash'
  | 'control_character'
  | 'dot_segment'
  | 'empty_segment'
  | 'not_nfc'
  | 'not_well_formed'

export const MAX_MANIFEST_PATH_LENGTH = 512
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

export function manifestPathProblem(path: string): PathProblem | null {
  if (path.length === 0) return 'empty'
  // A lone surrogate has no UTF-8 form, so it has no agreed canonical form either.
  if (LONE_SURROGATE.test(path)) return 'not_well_formed'
  if (path.length > MAX_MANIFEST_PATH_LENGTH) return 'too_long'
  if (path.startsWith('/')) return 'absolute'
  if (/^[A-Za-z]:/.test(path)) return 'drive_prefix'
  if (path.includes('\\')) return 'backslash'
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting NUL and other control characters is the point
  if (/[\u0000-\u001f\u007f]/.test(path)) return 'control_character'
  if (path.normalize('NFC') !== path) return 'not_nfc'
  for (const segment of path.split('/')) {
    if (segment === '') return 'empty_segment'
    if (segment === '.' || segment === '..') return 'dot_segment'
  }
  return null
}

/**
 * Two paths that name the same file on a case-insensitive or normalising filesystem collide. Upper
 * then lower case approximates case folding (`ß` and `SS`, `ς` and `σ` meet); `ẞ` lowers to `ß`, so
 * that is spelt out; and case mapping can decompose, so the key is normalised again.
 */
export const collisionKey = (path: string) =>
  path.normalize('NFC').toUpperCase().toLowerCase().replaceAll('ß', 'ss').normalize('NFC')

const encoder = new TextEncoder()

/** Byte order of the UTF-8 encoding, which is the order the manifest is sorted in. */
export function compareUtf8(a: string, b: string): number {
  const x = encoder.encode(a)
  const y = encoder.encode(b)
  const n = Math.min(x.length, y.length)
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number)
  return x.length - y.length
}
