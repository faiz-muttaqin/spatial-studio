import { existsSync, statfsSync } from 'node:fs'
import { dirname } from 'node:path'
import { PROCESS_LIMIT_MAXIMA } from '@pascal-app/core/import-contract'

/**
 * What one attempt may write on the data volume, plus a reserve that is never handed out. The
 * source copy staged into the attempt's `input/` is added per job at claim time. The defaults are
 * the converter contract's process maxima (§6), because no smaller envelope has been measured;
 * the reserve is a margin for the database, logs and the editor itself.
 */
export interface DiskReservation {
  scratchBytes: number
  outputBytes: number
  logBytes: number
  reserveBytes: number
}

export const DEFAULT_DISK_RESERVATION: DiskReservation = {
  scratchBytes: PROCESS_LIMIT_MAXIMA.scratchBytes,
  outputBytes: PROCESS_LIMIT_MAXIMA.outputBytes,
  logBytes: PROCESS_LIMIT_MAXIMA.logBytes,
  reserveBytes: 512 * 1024 * 1024,
}

export const attemptBudgetBytes = (r: DiskReservation) =>
  r.scratchBytes + r.outputBytes + r.logBytes

/**
 * Free bytes available to this (unprivileged) process on the volume holding `path`, measured on
 * the nearest directory that exists.
 */
export function volumeFreeBytes(path: string): number {
  let at = path
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at)
  const stats = statfsSync(at)
  return Number(stats.bavail) * Number(stats.bsize)
}
