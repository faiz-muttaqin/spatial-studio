import { spawn } from 'node:child_process'
import type { ConversionExit, RunningConversion } from './runner'

/**
 * Starts `argv` (a fixed executable and arguments, never a shell string) as the leader of a new
 * process group, so that the leader and every descendant that stays in the group can be stopped
 * together.
 *
 * Limits, both of which a real runner must close:
 * - a descendant that calls `setsid` leaves the group and survives this kill. The isolation gate's
 *   probe P9 shows that a real runner must also sweep every process of the attempt's own uid
 *   (per-attempt uid layout) or restart the worker's slot container;
 * - the group is detached, and its wall time is the supervisor's timer, so if the supervisor's
 *   process dies the converter runs on. A real runner must stop the converter at its wall time by
 *   a means that outlives the supervisor (the sandbox's own limit, or the slot's restart).
 */
export function spawnProcessGroup(
  argv: readonly [string, ...string[]],
  options: { cwd: string; env: Record<string, string> },
): RunningConversion & { pid: number } {
  const child = spawn(argv[0], argv.slice(1), {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: 'ignore',
  })
  const exited = new Promise<ConversionExit>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  const pid = child.pid
  if (pid === undefined) throw new Error(`could not start ${argv[0]}`)
  return { pid, exited, kill: (graceMs) => killProcessGroup(pid, graceMs) }
}

/**
 * Whether any member of the group is left. macOS answers EPERM, not ESRCH, once the only members
 * left are zombies waiting to be reaped, so there EPERM means gone. On Linux a zombie can be
 * signalled, so EPERM means a member under another uid that this process cannot stop: it is
 * reported as alive, and the kill fails rather than claiming a stop it did not make.
 */
const groupAlive = (pgid: number) => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return process.platform !== 'darwin'
    throw error
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForGroupGone(pgid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (groupAlive(pgid)) {
    if (Date.now() >= deadline) return false
    await sleep(20)
  }
  return true
}

/** SIGTERM to the group, then SIGKILL after `graceMs`; resolves when no member is left. */
export async function killProcessGroup(pgid: number, graceMs: number): Promise<void> {
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-pgid, name)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      // Whether anything is left is decided by `groupAlive` below, not by this answer.
      if (code !== 'ESRCH' && code !== 'EPERM') throw error
    }
  }
  signal('SIGTERM')
  if (await waitForGroupGone(pgid, graceMs)) return
  signal('SIGKILL')
  if (!(await waitForGroupGone(pgid, 5000)))
    throw new Error(`process group ${pgid} survived SIGKILL`)
}
