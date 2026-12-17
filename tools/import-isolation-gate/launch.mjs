// Stand-in for the worker's supervisor: starts ONE converter process the way the contract says to,
// and ends it the way the contract says to. It is harness code, not the product's supervisor, but it
// is the smallest thing that exercises the same kernel features: a per-attempt uid/gid, an allowlist
// environment, its own process group, and a sweep of every descendant on cancel.
//
//   node launch.mjs --cwd DIR [--uid N --gid N] [--sweep] [--spare-preexisting] [--grace MS] -- command args...
//
// The sweep never forks: a converter that has used up the PID limit must not be able to stop it, so it
// enumerates /proc and signals from this process. When the supervisor and the converter share a uid
// (the layouts that run every job as one user) the sweep would also end the worker's own idle
// process; --spare-preexisting spares what already ran when this supervisor started, identified by pid
// and start time. Nothing is ever spared because of what its command line says.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { sparedKeys, sweepTargets } from './lib.mjs'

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
const say = (o) => process.stdout.write(`${JSON.stringify(o)}\n`)

const sweptUid = uid ?? process.getuid()
// Recorded before the converter exists, so nothing the converter starts can be in it.
const spared =
  sweepEnabled && opts.includes('--spare-preexisting')
    ? sparedKeys(fs, '/proc', { uid: sweptUid, selfPid: process.pid })
    : new Set()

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

const targets = () => sweepTargets(fs, '/proc', { uid: sweptUid, selfPid: process.pid, spared })

// A supervisor holding only SETUID and SETGID may not signal another uid. It takes the converter's uid
// as its effective uid for the length of the kill, which lets it signal exactly what the converter
// could, and no one else's; its saved uid stays root, so it can take the effective uid back.
function asConverter(signalAll) {
  const home = process.geteuid()
  const switching = uid !== undefined && home !== uid
  if (switching) process.seteuid(uid)
  try {
    signalAll()
  } finally {
    if (switching) process.seteuid(home)
  }
}
const signal = (target, name) => {
  try {
    process.kill(target, name)
  } catch {}
}
const killAll = (pids) => asConverter(() => pids.forEach((pid) => signal(pid, 'SIGKILL')))

async function terminate(reason) {
  // The group signals need the converter's uid too: without CAP_KILL, root cannot signal it.
  asConverter(() => signal(-child.pid, 'SIGTERM'))
  await new Promise((r) => setTimeout(r, grace))
  asConverter(() => signal(-child.pid, 'SIGKILL'))
  let left = 0
  let sweepError
  if (sweepEnabled) {
    // A converter that called setsid and double-forked is out of the group; its uid is what is left.
    try {
      for (let i = 0; i < 20; i++) {
        const pids = targets()
        if (!pids.length) break
        killAll(pids)
        await new Promise((r) => setTimeout(r, 100))
      }
    } catch (e) {
      sweepError = String(e.code ?? e.message)
    }
    left = targets().length
  }
  say({
    sync: 'terminated',
    reason,
    sweptByUid: sweepEnabled,
    leftAfterSweep: left,
    sparedPreexisting: spared.size,
    ...(sweepError ? { sweepError } : {}),
  })
  process.exit(0)
}

process.on('SIGTERM', () => terminate('cancel'))
child.on('exit', (code, signal) => {
  say({ sync: 'child-exited', code, signal })
  if (sweepEnabled) terminate('child-exited')
  else process.exit(code ?? 1)
})
