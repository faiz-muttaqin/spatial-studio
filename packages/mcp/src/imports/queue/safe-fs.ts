import {
  chmodSync,
  lstatSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  type Stats,
  unlinkSync,
} from 'node:fs'

/**
 * Deletion inside managed storage without following links.
 *
 * Every removal is anchored at a path the contract helpers built (`jobDir`, `attemptDir`,
 * `sourcePath`, `stagingPath`) and must lie strictly inside the imports root. Links are removed
 * as links, never followed, at every depth; an intermediate component that is not a real
 * directory stops the removal. Before a directory is listed, its real path must equal the path
 * it was reached by, which catches a component swapped for a link since it was checked.
 *
 * Known limit: Node has no `unlinkat`/`openat`, so a window remains between that check and the
 * listing. Housekeeping therefore never sweeps an attempt that may still have a writer: one is
 * treated as live until the supervisor confirms its whole process tree stopped, or, when that was
 * never confirmed, for the abandoned-attempt grace period, which relies on the runner bounding
 * the converter's wall time by itself (see `housekeeping.ts` and `RunningConversion`).
 */

export interface RemovalTally {
  removedFiles: number
  removedDirs: number
  reclaimedBytes: number
  errors: string[]
  /** Called after each removal; the crash tests use it to die half way through a tree. */
  onRemoved?: () => void
}

export const newTally = (onRemoved?: () => void): RemovalTally => ({
  removedFiles: 0,
  removedDirs: 0,
  reclaimedBytes: 0,
  errors: [],
  onRemoved,
})

const errno = (error: unknown) => (error as NodeJS.ErrnoException)?.code

export function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path)
  } catch (error) {
    if (errno(error) === 'ENOENT' || errno(error) === 'ENOTDIR') return null
    throw error
  }
}

function relativeInside(root: string, target: string): string[] {
  if (!target.startsWith(`${root}/`)) throw new Error(`${target} is not inside ${root}`)
  const parts = target.slice(root.length + 1).split('/')
  if (parts.some((p) => p === '' || p === '.' || p === '..' || p.includes('\0')))
    throw new Error(`${target} is not a normalised managed path`)
  return parts
}

/**
 * True when every component strictly between `root` and `target` exists and is a real directory
 * (not a link), so an `lstat` of `target` describes a file inside the root.
 */
export function insideRealDirectories(root: string, target: string): boolean {
  const parts = relativeInside(root, target)
  let at = root
  for (const part of parts.slice(0, -1)) {
    at = `${at}/${part}`
    const stats = lstatOrNull(at)
    if (!stats || stats.isSymbolicLink() || !stats.isDirectory()) return false
  }
  return true
}

/** The regular file at a managed path, or null when it is missing, a link, or reached through one. */
export function managedFileStats(root: string, target: string): Stats | null {
  if (!insideRealDirectories(root, target)) return null
  const stats = lstatOrNull(target)
  return stats?.isFile() ? stats : null
}

/** Removes `target` (a file, a link or a whole directory tree) without following any link. */
export function removeManaged(root: string, target: string, tally: RemovalTally): void {
  const parts = relativeInside(root, target)
  let at = root
  for (const part of parts.slice(0, -1)) {
    at = `${at}/${part}`
    const stats = lstatOrNull(at)
    if (!stats) return
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      tally.errors.push(
        `${at.slice(root.length + 1)}: not a real directory; nothing under it removed`,
      )
      return
    }
  }
  removeEntry(root, realpathSync(root), target, tally)
}

/**
 * Removes everything under `dir` except the regular files in `keep`. Directories left empty are
 * removed, and so is `dir` itself when nothing in it is kept. A link or a file where `dir` should
 * be is removed as such.
 */
export function pruneManaged(
  root: string,
  dir: string,
  keep: ReadonlySet<string>,
  tally: RemovalTally,
): void {
  if (!insideRealDirectories(root, dir)) {
    tally.errors.push(`${dir.slice(root.length + 1)}: reached through a link; left alone`)
    return
  }
  const stats = lstatOrNull(dir)
  if (!stats) return
  const rootReal = realpathSync(root)
  if (stats.isSymbolicLink() || !stats.isDirectory()) removeEntry(root, rootReal, dir, tally)
  else pruneDirectory(root, rootReal, dir, keep, tally)
}

const holdsKept = (path: string, keep: ReadonlySet<string>) => {
  const prefix = `${path}/`
  for (const k of keep) if (k.startsWith(prefix)) return true
  return false
}

function pruneDirectory(
  root: string,
  rootReal: string,
  dir: string,
  keep: ReadonlySet<string>,
  tally: RemovalTally,
): void {
  if (!holdsKept(dir, keep)) {
    removeEntry(root, rootReal, dir, tally)
    return
  }
  if (!sameRealPath(root, rootReal, dir, tally)) return
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (error) {
    tally.errors.push(`${dir.slice(root.length + 1)}: ${errno(error) ?? String(error)}`)
    return
  }
  for (const name of names) {
    const path = `${dir}/${name}`
    const stats = lstatOrNull(path)
    if (!stats) continue
    if (keep.has(path) && stats.isFile()) continue
    if (stats.isDirectory() && !stats.isSymbolicLink() && holdsKept(path, keep))
      pruneDirectory(root, rootReal, path, keep, tally)
    else removeEntry(root, rootReal, path, tally)
  }
}

function sameRealPath(root: string, rootReal: string, dir: string, tally: RemovalTally): boolean {
  let real: string
  try {
    real = realpathSync(dir)
  } catch (error) {
    if (errno(error) !== 'ENOENT')
      tally.errors.push(`${dir.slice(root.length + 1)}: ${errno(error)}`)
    return false
  }
  if (real === rootReal + dir.slice(root.length)) return true
  tally.errors.push(`${dir.slice(root.length + 1)}: resolves outside its own path; left alone`)
  return false
}

function removeEntry(root: string, rootReal: string, path: string, tally: RemovalTally): void {
  const stats = lstatOrNull(path)
  if (!stats) return
  try {
    if (stats.isDirectory() && !stats.isSymbolicLink()) {
      if (!sameRealPath(root, rootReal, path, tally)) return
      // Read-only staged input (0550) must become writable by its owner before its entries go.
      if ((stats.mode & 0o700) !== 0o700) chmodSync(path, (stats.mode & 0o7777) | 0o700)
      for (const name of readdirSync(path)) removeEntry(root, rootReal, `${path}/${name}`, tally)
      rmdirSync(path)
      tally.removedDirs += 1
    } else {
      unlinkSync(path)
      tally.removedFiles += 1
      // A hard link elsewhere keeps the bytes alive; only the last link frees them.
      if (stats.isFile() && stats.nlink <= 1) tally.reclaimedBytes += stats.size
    }
    tally.onRemoved?.()
  } catch (error) {
    if (errno(error) !== 'ENOENT')
      tally.errors.push(`${path.slice(root.length + 1)}: ${errno(error) ?? String(error)}`)
  }
}
