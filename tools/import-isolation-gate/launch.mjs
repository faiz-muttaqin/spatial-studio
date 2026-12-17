// Stand-in for the worker's supervisor: starts ONE converter process the way the contract says to,
// and ends it the way the contract says to. It is harness code, not the product's supervisor, but it
// is the smallest thing that exercises the same kernel features: a per-attempt uid/gid, an allowlist
// environment, its own process group, and a sweep of every descendant on cancel.
//
//   node launch.mjs --cwd DIR [--uid N --gid N] [--sweep] [--spare CMDLINE] [--grace MS] -- command args...
// --spare names the supervisor's own long-lived process (here the idle container command) so that a
// sweep by uid never ends the worker itself.
import { spawn, spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'

const argv = process.argv.slice(2)
const split = argv.indexOf('--')
const opts = argv.slice(0, split)
const command = argv.slice(split + 1)
const opt = (name) => (opts.includes(name) ? opts[opts.indexOf(name) + 1] : undefined)
const cwd = opt('--cwd')
const uid = opt('--uid') === undefined ? undefined : Number(opt('--uid'))
const gid = opt('--gid') === undefined ? undefined : Number(opt('--gid'))
const grace = Number(opt('--grace') ?? 1500)
const sweepEnabled = opts.includes('--sweep')
const spare = opt('--spare')
const say = (o) => process.stdout.write(`${JSON.stringify(o)}\n`)

// Only these variables reach the converter. Nothing from the application's environment does.
const env = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: cwd, TMPDIR: cwd, LANG: 'C.UTF-8' }

// The directory change happens after the uid change, so a supervisor that only holds SETUID and
// SETGID (no DAC override) can still start a converter inside a directory only that uid may enter.
const child = spawn('/bin/sh', ['-c', 'cd "$0" && exec "$@"', cwd, ...command], {
  env,
  uid,
  gid,
  detached: true,
  stdio: ['inherit', 'inherit', 'inherit'],
})
child.on('error', (e) => {
  say({ sync: 'launch-failed', error: String(e.code ?? e.message) })
  process.exit(126)
})
say({ sync: 'launched', launcherPid: process.pid, childPid: child.pid })

function ownedBy(pid) {
  try {
    return Number(/^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1])
  } catch {
    return undefined
  }
}
const survivors = () =>
  readdirSync('/proc')
    .filter((n) => /^\d+$/.test(n) && Number(n) > 1 && Number(n) !== process.pid)
    .map(Number)
    .filter((pid) => ownedBy(pid) === (uid ?? process.getuid()))
    .filter((pid) => {
      try {
        return (
          !spare ||
          !readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').startsWith(spare)
        )
      } catch {
        return false
      }
    })

async function terminate(reason) {
  const group = () => {
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {}
  }
  group()
  await new Promise((r) => setTimeout(r, grace))
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {}
  let left = 0
  if (sweepEnabled) {
    // A converter that called setsid and double-forked is out of the group; its uid is what is left.
    for (let i = 0; i < 20; i++) {
      const pids = survivors()
      left = pids.length
      if (!left) break
      if (uid !== undefined && process.getuid() !== uid) {
        // A supervisor holding only SETUID/SETGID may not signal another uid, so the sweep runs as
        // that uid: it can signal exactly the processes the converter could, and no one else's.
        spawnSync(
          process.execPath,
          [
            '-e',
            'for (const p of process.argv.slice(1)) try { process.kill(Number(p), "SIGKILL") } catch {}',
            ...pids.map(String),
          ],
          { uid, gid },
        )
      } else {
        for (const pid of pids)
          try {
            process.kill(pid, 'SIGKILL')
          } catch {}
      }
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  say({ sync: 'terminated', reason, sweptByUid: sweepEnabled, leftAfterSweep: left })
  process.exit(0)
}

process.on('SIGTERM', () => terminate('cancel'))
child.on('exit', (code, signal) => {
  say({ sync: 'child-exited', code, signal })
  if (sweepEnabled) terminate('child-exited')
  else process.exit(code ?? 1)
})
