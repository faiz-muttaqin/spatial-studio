import { spawn } from 'node:child_process'
import type { ConversionExit, RunningConversion } from './runner'

/**
 * Starts `argv` (a fixed executable and arguments, never a shell string) as the leader of a new
 * process group, so that the leader and every descendant that stays in the group can be stopped
 * together.
 *
 * Limit: a descendant that calls `setsid` leaves the group and survives this kill. The isolation
 * gate's probe P9 shows that a real runner must also sweep every process of the attempt's own uid
 * (per-attempt uid layout) or restart the worker's slot container; a process group alone is not
 * enough for an untrusted converter.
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
 * Whether any member of the group can still be signalled. macOS answers EPERM, not ESRCH, once
 * the only members left are zombies waiting to be reaped; every member here runs under this
 * process's own uid, so a member it may not signal is one of those.
 */
const groupAlive = (pgid: number) => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH' || code === 'EPERM') return false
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
      if (code !== 'ESRCH' && code !== 'EPERM') throw error
    }
  }
  signal('SIGTERM')
  if (await waitForGroupGone(pgid, graceMs)) return
  signal('SIGKILL')
  if (!(await waitForGroupGone(pgid, 5000)))
    throw new Error(`process group ${pgid} survived SIGKILL`)
}
