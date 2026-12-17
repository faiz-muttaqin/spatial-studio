import { randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmdirSync,
  type Stats,
  unlinkSync,
} from 'node:fs'
import { dirname } from 'node:path'

/**
 * Deletion inside managed storage that never follows a link and cannot be redirected by one.
 *
 * Every removal is anchored at a path the contract helpers built (`jobDir`, `attemptDir`,
 * `sourcePath`, `stagingPath`) and must lie strictly inside the imports root, below components
 * that are real directories. A file or link is unlinked (unlink never follows a final link). A
 * directory is first renamed into a fresh 0700 tombstone directory beside it (`.removing-<hex>`):
 * rename does not follow a final link either, so whatever was at the path at that instant is now
 * inside a directory only this process can enter. The tombstone is then emptied one directory at
 * a time:
 * - each directory is opened with `O_NOFOLLOW | O_DIRECTORY`, so a link in its place is never
 *   opened, and its device and inode are taken from that descriptor (same device as the tombstone);
 * - modes are changed only through that descriptor (`fchmod`), never through a path;
 * - before every listing, unlink, rename and rmdir inside it, the path must still be that same
 *   directory; a swap is reported and the rest is left for the next run;
 * - subdirectories are renamed out into the tombstone root before they are opened, so every
 *   directory is read at a path whose parent is the tombstone.
 * A tombstone left by a crash is found by the next sweep and emptied the same way.
 *
 * Residual window: Node has no `unlinkat`/`renameat`, so a same-uid process could still swap a
 * directory between a check and the single syscall after it (microseconds, not reachable from
 * any step this module exposes). In the deployment, converters run under another uid or in
 * another container and cannot enter a tombstone at all.
 */

export interface RemovalTally {
  removedFiles: number
  removedDirs: number
  /** Allocated bytes (`blocks × 512`) of removed regular files whose last link went. */
  reclaimedBytes: number
  errors: string[]
  /** Called after each removal; the crash tests use it to die half way through a tree. */
  onRemoved?: () => void
  /** Called once a directory being removed is opened and checked, before it is listed. */
  onVerified?: (dir: string) => void
}

export const newTally = (
  onRemoved?: () => void,
  onVerified?: (dir: string) => void,
): RemovalTally => ({
  removedFiles: 0,
  removedDirs: 0,
  reclaimedBytes: 0,
  errors: [],
  onRemoved,
  onVerified,
})

/** The name of a tombstone directory; a leftover one is removed by the next sweep. */
export const TOMBSTONE = /^\.removing-[0-9a-f]{16}$/

const errno = (error: unknown) => (error as NodeJS.ErrnoException)?.code

export function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path)
  } catch (error) {
    if (errno(error) === 'ENOENT' || errno(error) === 'ENOTDIR') return null
    throw error
  }
}

const isRealDirectory = (stats: Stats) => stats.isDirectory() && !stats.isSymbolicLink()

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
    if (!stats || !isRealDirectory(stats)) return false
  }
  return true
}

/** The regular file at a managed path, or null when it is missing, a link, or reached through one. */
export function managedFileStats(root: string, target: string): Stats | null {
  if (!insideRealDirectories(root, target)) return null
  const stats = lstatOrNull(target)
  return stats?.isFile() ? stats : null
}

const relativeTo = (root: string, path: string) =>
  path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path

/** The directory at `path`, opened without following a link, with its identity. */
function openDirectory(path: string): { fd: number; stats: Stats } | null {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  } catch (error) {
    const code = errno(error)
    if (code === 'ELOOP' || code === 'ENOTDIR' || code === 'ENOENT') return null
    throw error
  }
  return { fd, stats: fstatSync(fd) }
}

/**
 * Gives the owner write and search permission on a directory, through a descriptor opened
 * without following a link (never `chmod` through a path). Moving a directory to another parent
 * needs write permission on it, to update its `..`, and read-only staged input (0550) has none.
 */
function makeOwnerWritable(path: string): void {
  const opened = openDirectory(path)
  if (!opened) return
  try {
    if ((opened.stats.mode & 0o700) !== 0o700)
      fchmodSync(opened.fd, (opened.stats.mode & 0o7777) | 0o700)
  } finally {
    closeSync(opened.fd)
  }
}

/** Still the very directory that was opened: not removed, not replaced, not swapped for a link. */
function sameDirectory(path: string, id: Stats): boolean {
  return directoryState(path, id) === 'same'
}

/** `gone` (another reconciler removed it) is quiet; `replaced` is reported. */
function directoryState(path: string, id: Stats): 'same' | 'gone' | 'replaced' {
  const stats = lstatOrNull(path)
  if (!stats) return 'gone'
  return isRealDirectory(stats) && stats.dev === id.dev && stats.ino === id.ino
    ? 'same'
    : 'replaced'
}

function unlinkCounting(root: string, path: string, stats: Stats, tally: RemovalTally): void {
  try {
    unlinkSync(path)
    tally.removedFiles += 1
    // A hard link elsewhere keeps the blocks; only the last link frees them.
    if (stats.isFile() && stats.nlink <= 1) tally.reclaimedBytes += stats.blocks * 512
    tally.onRemoved?.()
  } catch (error) {
    if (errno(error) !== 'ENOENT')
      tally.errors.push(`${relativeTo(root, path)}: ${errno(error) ?? String(error)}`)
  }
}

/** Removes `target` (a file, a link or a whole directory tree) without following any link. */
export function removeManaged(root: string, target: string, tally: RemovalTally): void {
  const parts = relativeInside(root, target)
  let at = root
  for (const part of parts.slice(0, -1)) {
    at = `${at}/${part}`
    const stats = lstatOrNull(at)
    if (!stats) return
    if (!isRealDirectory(stats)) {
      tally.errors.push(`${relativeTo(root, at)}: not a real directory; nothing under it removed`)
      return
    }
  }
  const stats = lstatOrNull(target)
  if (!stats) return
  if (!isRealDirectory(stats)) {
    unlinkCounting(root, target, stats, tally)
    return
  }
  const tomb = `${dirname(target)}/.removing-${randomBytes(8).toString('hex')}`
  try {
    mkdirSync(tomb, { mode: 0o700 })
    makeOwnerWritable(target)
    renameSync(target, `${tomb}/${randomBytes(8).toString('hex')}`)
  } catch (error) {
    // ENOENT: another reconciler removed it first.
    if (errno(error) !== 'ENOENT')
      tally.errors.push(`${relativeTo(root, target)}: ${errno(error) ?? String(error)}`)
    try {
      rmdirSync(tomb)
    } catch {}
    return
  }
  drainTombstone(root, tomb, tally)
}

/** Empties and removes a tombstone directory (this run's, or one a crash left behind). */
function drainTombstone(root: string, tomb: string, tally: RemovalTally): void {
  const opened = openDirectory(tomb)
  if (!opened) return
  const tombId = opened.stats
  closeSync(opened.fd)
  let pending: string[]
  try {
    pending = readdirSync(tomb).map((name) => `${tomb}/${name}`)
  } catch (error) {
    if (errno(error) !== 'ENOENT')
      tally.errors.push(`${relativeTo(root, tomb)}: ${errno(error) ?? String(error)}`)
    return
  }
  while (pending.length) {
    const path = pending.shift()!
    const tombState = directoryState(tomb, tombId)
    if (tombState === 'gone') return
    if (tombState === 'replaced') {
      tally.errors.push(`${relativeTo(root, tomb)}: replaced while being emptied; left alone`)
      return
    }
    const directory = openDirectory(path)
    if (!directory) {
      const stats = lstatOrNull(path)
      if (stats) unlinkCounting(root, path, stats, tally)
      continue
    }
    try {
      emptyDirectory(root, tomb, path, directory, tombId, pending, tally)
    } finally {
      closeSync(directory.fd)
    }
  }
  if (!sameDirectory(tomb, tombId)) return
  try {
    rmdirSync(tomb)
  } catch (error) {
    if (errno(error) !== 'ENOENT')
      tally.errors.push(
        `${relativeTo(root, tomb)}: ${errno(error) ?? String(error)}; left for the next run`,
      )
  }
}

function emptyDirectory(
  root: string,
  tomb: string,
  path: string,
  { fd, stats: id }: { fd: number; stats: Stats },
  tombId: Stats,
  pending: string[],
  tally: RemovalTally,
): void {
  const swapped = () => {
    if (directoryState(path, id) === 'gone') return
    tally.errors.push(`${relativeTo(root, path)}: replaced while being removed; left alone`)
  }
  if (id.dev !== tombId.dev) {
    tally.errors.push(`${relativeTo(root, path)}: on another device; left alone`)
    return
  }
  // Read-only staged input (0550) must become writable by its owner before its entries go.
  if ((id.mode & 0o700) !== 0o700) fchmodSync(fd, (id.mode & 0o7777) | 0o700)
  tally.onVerified?.(path)
  // A writer still inside can add entries after a listing; a few rounds, then the next run.
  for (let round = 0; round < 3; round++) {
    if (!sameDirectory(path, id)) {
      swapped()
      return
    }
    let names: string[]
    try {
      names = readdirSync(path)
    } catch (error) {
      if (errno(error) !== 'ENOENT')
        tally.errors.push(`${relativeTo(root, path)}: ${errno(error) ?? String(error)}`)
      return
    }
    for (const name of names) {
      if (!sameDirectory(path, id)) {
        swapped()
        return
      }
      const child = `${path}/${name}`
      const stats = lstatOrNull(child)
      if (!stats) continue
      if (isRealDirectory(stats)) {
        const moved = `${tomb}/${randomBytes(8).toString('hex')}`
        try {
          makeOwnerWritable(child)
          if (!sameDirectory(path, id)) {
            swapped()
            return
          }
          renameSync(child, moved)
          pending.push(moved)
        } catch (error) {
          if (errno(error) !== 'ENOENT')
            tally.errors.push(`${relativeTo(root, child)}: ${errno(error) ?? String(error)}`)
        }
      } else unlinkCounting(root, child, stats, tally)
    }
    if (!sameDirectory(path, id)) {
      swapped()
      return
    }
    try {
      rmdirSync(path)
      tally.removedDirs += 1
      tally.onRemoved?.()
      return
    } catch (error) {
      if (errno(error) === 'ENOENT') return
      if (errno(error) !== 'ENOTEMPTY' && errno(error) !== 'EEXIST') {
        tally.errors.push(`${relativeTo(root, path)}: ${errno(error) ?? String(error)}`)
        return
      }
    }
  }
  tally.errors.push(
    `${relativeTo(root, path)}: kept changing while being removed; left for the next run`,
  )
}

/**
 * Removes an empty directory, and only an empty one: a concurrent writer that has just created
 * something in it keeps it. Never follows a link (rmdir of a link fails).
 */
export function removeIfEmpty(root: string, dir: string, tally: RemovalTally): void {
  relativeInside(root, dir)
  try {
    rmdirSync(dir)
    tally.removedDirs += 1
    tally.onRemoved?.()
  } catch (error) {
    const code = errno(error)
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'ENOTDIR')
      tally.errors.push(`${relativeTo(root, dir)}: ${code ?? String(error)}`)
  }
}

/**
 * Removes everything under `dir` except the regular files in `keep`. Directories that hold no
 * kept file are removed whole. A link or a file where `dir` should be is removed as such.
 */
export function pruneManaged(
  root: string,
  dir: string,
  keep: ReadonlySet<string>,
  tally: RemovalTally,
): void {
  const parts = relativeInside(root, dir)
  let at = root
  for (const part of parts.slice(0, -1)) {
    at = `${at}/${part}`
    const stats = lstatOrNull(at)
    // Gone: another reconciler removed the job after this one listed it; nothing is left to prune.
    if (!stats) return
    if (!isRealDirectory(stats)) {
      tally.errors.push(`${relativeTo(root, dir)}: reached through a link; left alone`)
      return
    }
  }
  pruneDirectory(root, dir, keep, tally)
}

const holdsKept = (path: string, keep: ReadonlySet<string>) => {
  const prefix = `${path}/`
  for (const k of keep) if (k.startsWith(prefix)) return true
  return false
}

function pruneDirectory(
  root: string,
  dir: string,
  keep: ReadonlySet<string>,
  tally: RemovalTally,
): void {
  if (!holdsKept(dir, keep)) {
    removeManaged(root, dir, tally)
    return
  }
  const opened = openDirectory(dir)
  if (!opened) {
    removeManaged(root, dir, tally)
    return
  }
  try {
    tally.onVerified?.(dir)
    if (!sameDirectory(dir, opened.stats)) {
      tally.errors.push(`${relativeTo(root, dir)}: replaced while being pruned; left alone`)
      return
    }
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch (error) {
      tally.errors.push(`${relativeTo(root, dir)}: ${errno(error) ?? String(error)}`)
      return
    }
    for (const name of names) {
      if (!sameDirectory(dir, opened.stats)) {
        tally.errors.push(`${relativeTo(root, dir)}: replaced while being pruned; left alone`)
        return
      }
      const path = `${dir}/${name}`
      const stats = lstatOrNull(path)
      if (!stats) continue
      if (keep.has(path) && stats.isFile()) continue
      if (isRealDirectory(stats) && holdsKept(path, keep)) pruneDirectory(root, path, keep, tally)
      else removeManaged(root, path, tally)
    }
  } finally {
    closeSync(opened.fd)
  }
}
