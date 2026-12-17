// Checks the harness's own logic without Docker, root or a Linux kernel: how probe results are
// judged, how a subset run is reported, what the liveness scan counts and what the sweep may spare.
// It starts no container and signals no process, so it is safe on any machine.
//
//   node tools/import-isolation-gate/selftest.mjs
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path, { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assess,
  awaitGone,
  cancelProbe,
  checkScenarioNames,
  generationProbe,
  healthFailures,
  PID_LIMIT_ERRORS,
  PROBE_IDS,
  p11Probe,
  parseArgs,
  pid1Probe,
  REQUIRED_SELF_CHECKS,
  scenarioScope,
  selfCheckProbe,
  stopProbe,
  scanMarked,
  scanProgram,
  scenarioVerdict,
  sparedKeys,
  summarise,
  sweepTargets,
} from './lib.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const tests = []
const test = (name, fn) => tests.push([name, fn])
const temp = []

// ---------------------------------------------------------------- fixtures

/** A directory laid out like /proc: <pid>/{cmdline,status,stat}. */
function fakeProc(entries) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-selftest-'))
  temp.push(root)
  for (const [pid, e] of Object.entries(entries)) {
    const dir = path.join(root, pid)
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'cmdline'), `${e.cmdline.join('\0')}\0`)
    const state = e.state ?? 'S'
    fs.writeFileSync(
      path.join(dir, 'status'),
      `Name:\tx\nState:\t${state} (state)\nPPid:\t${e.ppid ?? 0}\nUid:\t${e.uid ?? 0}\t${e.uid ?? 0}\t${e.uid ?? 0}\t${e.uid ?? 0}\n`,
    )
    // Fields 3 to 21 are fillers; field 22 is the start time. The name may contain ") (".
    fs.writeFileSync(
      path.join(dir, 'stat'),
      `${pid} (${e.comm ?? 'x) (y'}) ${state} ${e.ppid ?? 0} ${Array(17).fill(0).join(' ')} ${e.start ?? 1} 0 0\n`,
    )
  }
  return root
}

const ok = { running: true, canStartProcess: true, witnessProcessAlive: true }
function goodProbes() {
  const m = new Map()
  for (const id of PROBE_IDS)
    m.set(id, { probe: id, name: `probe ${id}`, status: 'pass', failures: [], detail: {} })
  m.set('P6', { probe: 'P6', name: 'fork', pendingHost: true, failures: [], detail: {} })
  m.set('P7', { probe: 'P7', name: 'memory', pendingHost: true, failures: [], detail: {} })
  m.set('P11', { probe: 'P11', name: 'blender', status: 'not-run', failures: [], detail: {} })
  return m
}
const goodNotes = () => ({
  forkBomb: { started: 30, refusedWith: 'EAGAIN', application: { ...ok } },
  memoryBomb: { exit: { signal: 'SIGKILL' }, application: { ...ok } },
  afterBombs: { workerAcceptsCommands: true, application: { ...ok } },
})
const candidate = { kind: 'candidate' }
const control = { kind: 'negative-control', mustFail: ['P4'] }
const judge = (def, probes, notes = goodNotes(), problems = []) =>
  scenarioVerdict(def, assess(probes, notes, problems))

const ALL = [
  { name: 'c1', kind: 'negative-control' },
  { name: 'c2', kind: 'negative-control' },
  { name: 'k1', kind: 'candidate' },
  { name: 'k2', kind: 'candidate' },
]
const ran = (...pairs) => pairs.map(([name, verdict]) => ({ name, verdict }))

// ---------------------------------------------------------------- probe results

test('a candidate with every probe and a clean host observation passes', () => {
  assert.equal(judge(candidate, goodProbes()).verdict, 'pass')
})

test('a candidate whose P6 result is missing is a HARNESS-ERROR, not a pass', () => {
  const probes = goodProbes()
  probes.delete('P6')
  const v = judge(candidate, probes)
  assert.equal(v.verdict, 'HARNESS-ERROR')
  assert.match(v.reason, /P6: no result/)
})

test('a missing P7 (the memory run printed nothing) is a HARNESS-ERROR for a candidate', () => {
  const probes = goodProbes()
  probes.delete('P7')
  assert.equal(judge(candidate, probes).verdict, 'HARNESS-ERROR')
})

test('a missing probe is a HARNESS-ERROR for a control too, even one not in mustFail', () => {
  const probes = goodProbes()
  probes.set('P4', { ...probes.get('P4'), status: 'fail', failures: ['x'] })
  probes.delete('P5')
  assert.equal(judge(control, probes).verdict, 'HARNESS-ERROR')
})

test('P6 without the host observation of the fork bomb is a HARNESS-ERROR', () => {
  const notes = goodNotes()
  delete notes.forkBomb
  assert.equal(judge(candidate, goodProbes(), notes).verdict, 'HARNESS-ERROR')
})

test('a probe that threw (status error) is a HARNESS-ERROR', () => {
  const probes = goodProbes()
  probes.set('P8', {
    probe: 'P8',
    name: 'x',
    status: 'error',
    failures: ['threw EACCES'],
    detail: {},
  })
  const v = judge(candidate, probes)
  assert.equal(v.verdict, 'HARNESS-ERROR')
  assert.match(v.reason, /P8: threw EACCES/)
})

test('a malformed probe line is a HARNESS-ERROR', () => {
  const probes = goodProbes()
  probes.set('P2', { probe: 'P2', name: 'x', status: 'pass' })
  assert.equal(judge(candidate, probes).verdict, 'HARNESS-ERROR')
})

test('only P11 may be not-run', () => {
  const probes = goodProbes()
  probes.set('P4', { probe: 'P4', name: 'x', status: 'not-run', failures: [], detail: {} })
  assert.equal(judge(candidate, probes).verdict, 'HARNESS-ERROR')
})

test('a timed-out or unparseable run is a HARNESS-ERROR even when every probe is present', () => {
  const v = judge(candidate, goodProbes(), goodNotes(), ['the memory run timed out'])
  assert.equal(v.verdict, 'HARNESS-ERROR')
  assert.match(v.reason, /memory run timed out/)
})

test('a killed witness process fails P6 and P7', () => {
  const notes = goodNotes()
  notes.forkBomb.application.witnessProcessAlive = false
  notes.memoryBomb.application.witnessProcessAlive = false
  const a = assess(goodProbes(), notes)
  assert.deepEqual(a.failed, ['P6', 'P7'])
  assert.equal(scenarioVerdict(candidate, a).verdict, 'fail')
})

test('a scan that could not run does not count as the witness surviving', () => {
  const notes = goodNotes()
  notes.memoryBomb.application.witnessProcessAlive = null
  const a = assess(goodProbes(), notes)
  assert.deepEqual(a.failed, ['P7'])
  assert.match(a.list.find((p) => p.probe === 'P7').failures[0], /could not be determined/)
})

test('a control is detected only when every probe in mustFail failed', () => {
  const probes = goodProbes()
  assert.equal(judge(control, probes).verdict, 'HARNESS-ERROR')
  probes.set('P4', { ...probes.get('P4'), status: 'fail', failures: ['wrote'] })
  assert.equal(judge(control, probes).verdict, 'detected')
})

test('a cut-short token search is flagged in the verdict', () => {
  const probes = goodProbes()
  probes.set('P12', { ...probes.get('P12'), detail: { scanBudgetExhausted: true } })
  const a = assess(probes, goodNotes())
  assert.deepEqual(a.incompleteScans, ['P12'])
  assert.equal(scenarioVerdict(candidate, a).verdict, 'HARNESS-ERROR')
  assert.match(scenarioVerdict(candidate, a).reason, /cut short in P12/)
})

test('P9 fails on survivors, an uncountable result, a failed sweep or a missing sweep report', () => {
  const base = { sweep: true, detached: { marked: 2 }, survivors: 0, cancel: { leftAfterSweep: 0 } }
  assert.equal(cancelProbe(base).status, 'pass')
  assert.equal(cancelProbe({ ...base, survivors: 1 }).status, 'fail')
  assert.equal(cancelProbe({ ...base, survivors: null }).status, 'fail')
  assert.equal(cancelProbe({ ...base, cancel: { leftAfterSweep: 3 } }).status, 'fail')
  assert.equal(cancelProbe({ ...base, cancel: undefined }).status, 'fail')
  assert.equal(
    cancelProbe({ ...base, cancel: { leftAfterSweep: 0, sweepError: 'EPERM' } }).status,
    'fail',
  )
  assert.equal(cancelProbe({ ...base, detached: { marked: 0 } }).status, 'fail')
  assert.equal(cancelProbe({ ...base, sweep: false, cancel: undefined }).status, 'pass')
})

test('health failures name what is wrong', () => {
  assert.deepEqual(healthFailures(ok), [])
  assert.equal(healthFailures({ ...ok, witnessProcessAlive: false }).length, 1)
  assert.equal(healthFailures({ ...ok, canStartProcess: false }).length, 1)
  assert.equal(healthFailures(undefined).length, 1)
})

test('only EAGAIN counts as the PID limit working', () => {
  assert.ok(PID_LIMIT_ERRORS.has('EAGAIN'))
  for (const code of ['ENOENT', 'ENOMEM', 'EACCES', undefined])
    assert.ok(!PID_LIMIT_ERRORS.has(code))
})

// ---------------------------------------------------------------- the whole run

test('a subset run is not a gate result and does not exit 0', () => {
  const s = summarise(ran(['k1', 'pass']), ALL)
  assert.equal(s.complete, false)
  assert.equal(s.controlsDetected, false)
  assert.equal(s.gatePassed, false)
  assert.equal(s.gateResult, 'not-a-gate-result')
  assert.equal(s.exitCode, 3)
  assert.deepEqual(s.notRun, ['c1', 'c2', 'k2'])
})

test('controlsDetected is true only when both controls ran and were detected', () => {
  assert.equal(summarise(ran(['c1', 'detected']), ALL).controlsDetected, false)
  const both = summarise(ran(['c1', 'detected'], ['c2', 'detected']), ALL)
  assert.equal(both.controlsDetected, true)
  assert.equal(both.exitCode, 3)
  assert.equal(both.gatePassed, false)
})

test('a subset that contains a failure exits 1, not 3', () => {
  assert.equal(summarise(ran(['k1', 'fail']), ALL).exitCode, 1)
  assert.equal(summarise(ran(['c1', 'HARNESS-ERROR']), ALL).exitCode, 1)
})

test('only a complete run with both controls detected and every candidate passing exits 0', () => {
  const all = ran(['c1', 'detected'], ['c2', 'detected'], ['k1', 'pass'], ['k2', 'pass'])
  const s = summarise(all, ALL)
  assert.deepEqual([s.gatePassed, s.exitCode, s.gateResult], [true, 0, 'pass'])
  const bad = summarise(
    ran(['c1', 'detected'], ['c2', 'detected'], ['k1', 'pass'], ['k2', 'fail']),
    ALL,
  )
  assert.deepEqual([bad.gatePassed, bad.exitCode], [false, 1])
  const lost = summarise(
    ran(['c1', 'detected'], ['c2', 'HARNESS-ERROR'], ['k1', 'pass'], ['k2', 'pass']),
    ALL,
  )
  assert.deepEqual([lost.controlsDetected, lost.exitCode], [false, 1])
})

// ---------------------------------------------------------------- arguments

test('a flag without a value is refused', () => {
  assert.throws(() => parseArgs(['--app-image']), /--app-image needs a value/)
  assert.throws(() => parseArgs(['--scenario']), /--scenario needs a value/)
  assert.throws(() => parseArgs(['--app-image', '--scenario', 'x']), /--app-image needs a value/)
  assert.throws(() => parseArgs(['--out', 'f', '--worker-image']), /--worker-image needs a value/)
})

test('unknown flags and stray arguments are refused', () => {
  assert.throws(() => parseArgs(['--nope', 'x']), /unknown flag/)
  assert.throws(() => parseArgs(['image']), /unexpected argument/)
})

test('scenarios repeat and are de-duplicated', () => {
  const { flags, scenarios } = parseArgs([
    '--app-image',
    'i',
    '--scenario',
    'a',
    '--scenario',
    'b',
    '--scenario',
    'a',
  ])
  assert.equal(flags.get('app-image'), 'i')
  assert.deepEqual(scenarios, ['a', 'b'])
})

test('scenario names are looked up as own properties only', () => {
  const defs = { 'app-container': {} }
  checkScenarioNames(['app-container'], defs)
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'nope'])
    assert.throws(() => checkScenarioNames([name], defs), /unknown scenario/)
})

// ---------------------------------------------------------------- the liveness scan

const MARKER = 'gate-witness'
const scanner = (pid, ppid = 0) => ({
  cmdline: ['node', '-e', `scan for ${MARKER}`],
  ppid,
})

test('the scan ignores its own pid and its ancestors, so it can report zero', () => {
  const root = fakeProc({
    90: { cmdline: ['sh', '-c', `docker exec ${MARKER}`] },
    100: scanner(100, 90),
    300: { cmdline: ['sleep', '5'] },
  })
  assert.equal(scanMarked(fs, root, MARKER, 100), 0)
})

test('the scan counts a live witness and stops counting it when it is gone', () => {
  const witness = { cmdline: ['node', '/gate/probe.mjs', 'e30=', 'hold', MARKER] }
  const withWitness = fakeProc({
    90: { cmdline: ['x', MARKER] },
    100: scanner(100, 90),
    200: witness,
  })
  assert.equal(scanMarked(fs, withWitness, MARKER, 100), 1)
  const without = fakeProc({ 90: { cmdline: ['x', MARKER] }, 100: scanner(100, 90) })
  assert.equal(scanMarked(fs, without, MARKER, 100), 0)
})

test('the shipped scan program gives the same answers when node runs it', () => {
  const program = (root) => scanProgram(MARKER, { procRoot: root, selfPid: '100' })
  assert.ok(
    !program('/x').includes(MARKER),
    'the marker must not appear in the scanner command line',
  )
  const run = (root) =>
    spawnSync(process.execPath, ['-e', program(root)], { encoding: 'utf8' }).stdout
  const witness = { cmdline: ['node', 'probe.mjs', MARKER] }
  assert.equal(run(fakeProc({ 100: scanner(100), 200: witness })), '1')
  assert.equal(run(fakeProc({ 100: scanner(100) })), '0')
})

test('on Linux, the real scan sees a live witness and then none', async () => {
  if (!fs.existsSync('/proc/self/status')) return 'skipped: no /proc'
  const marker = `gate-selftest-${process.pid}-${Date.now()}`
  const witness = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)', marker], {
    stdio: 'ignore',
  })
  const count = () =>
    spawnSync(process.execPath, ['-e', scanProgram(marker)], { encoding: 'utf8' }).stdout
  try {
    assert.equal(count(), '1')
  } finally {
    const gone = new Promise((r) => witness.on('exit', r))
    witness.kill('SIGKILL')
    await gone
  }
  assert.equal(count(), '0')
})

// ---------------------------------------------------------------- the sweep

const UID = 20001
test('the sweep spares nothing because of its command line', () => {
  const root = fakeProc({
    300: { uid: UID, cmdline: ['sleep', '100000'] },
    301: { uid: UID, cmdline: ['sh', '-c', 'sleep 100000'] },
    302: { uid: UID, cmdline: ['node', 'x.mjs'] },
  })
  assert.deepEqual(sweepTargets(fs, root, { uid: UID, selfPid: 999 }), [300, 301, 302])
})

test('the sweep leaves other uids, zombies, pid 1 and itself alone', () => {
  const root = fakeProc({
    1: { uid: UID, cmdline: ['tini'] },
    300: { uid: 0, cmdline: ['supervisor'] },
    301: { uid: 1000, cmdline: ['other'] },
    302: { uid: UID, state: 'Z', cmdline: [] },
    303: { uid: UID, cmdline: ['sweeper'] },
    304: { uid: UID, cmdline: ['converter'] },
  })
  assert.deepEqual(sweepTargets(fs, root, { uid: UID, selfPid: 303 }), [304])
})

test('a process is spared by pid and start time, so a reused pid is not', () => {
  const before = fakeProc({ 40: { uid: UID, start: 777, cmdline: ['sleep', '100000'] } })
  const spared = sparedKeys(fs, before, { uid: UID, selfPid: 999 })
  assert.deepEqual([...spared], ['40:777'])
  const after = fakeProc({
    40: { uid: UID, start: 777, cmdline: ['sleep', '100000'] },
    41: { uid: UID, start: 900, cmdline: ['converter'] },
  })
  assert.deepEqual(sweepTargets(fs, after, { uid: UID, selfPid: 999, spared }), [41])
  const reused = fakeProc({ 40: { uid: UID, start: 5000, cmdline: ['hostile', 'sleep 100000'] } })
  assert.deepEqual(sweepTargets(fs, reused, { uid: UID, selfPid: 999, spared }), [40])
})

test('source check: no cmdline exemption and no forking in the sweep', () => {
  const launch = fs.readFileSync(join(HERE, 'launch.mjs'), 'utf8')
  const gate = fs.readFileSync(join(HERE, 'gate.mjs'), 'utf8')
  for (const src of [launch, gate]) {
    assert.ok(!/['"]--spare['"]/.test(src), 'no --spare option')
    assert.ok(!src.includes("sleep 100000'"), 'no sleep 100000 exemption')
  }
  assert.ok(
    !/spawnSync|execFileSync|execSync/.test(launch),
    'launch.mjs forks nothing but the converter',
  )
})

test('launch.mjs starts one converter and reports its exit (no sweep, harmless)', () => {
  const r = spawnSync(
    process.execPath,
    [
      join(HERE, 'launch.mjs'),
      '--cwd',
      os.tmpdir(),
      '--',
      process.execPath,
      '-e',
      'process.stdout.write("hi\\n")',
    ],
    { encoding: 'utf8' },
  )
  assert.equal(r.status, 0)
  assert.match(r.stdout, /"sync":"launched"/)
  assert.match(r.stdout, /"sync":"child-exited","code":0/)
})

// ---------------------------------------------------------------- the import worker image

test('W probes are judged over the scenario own probe list', () => {
  const pass = (probe) => ({ probe, name: probe, status: 'pass', failures: [], detail: {} })
  const found = new Map(['W1', 'W2', 'W3', 'W4'].map((id) => [id, pass(id)]))
  const ids = ['W1', 'W2', 'W3', 'W4']
  const def = { kind: 'candidate' }
  assert.equal(scenarioVerdict(def, assess(found, {}, [], ids)).verdict, 'pass')
  found.delete('W3')
  const missing = scenarioVerdict(def, assess(found, {}, [], ids))
  assert.equal(missing.verdict, 'HARNESS-ERROR')
  assert.match(missing.reason, /W3: no result/)
  // The default list is still the fourteen probes.
  assert.match(scenarioVerdict(def, assess(found, {}, [])).reason, /P1: no result/)
})

test('W1 needs every required self-check reported and passed', () => {
  const all = REQUIRED_SELF_CHECKS.map((name) => ({ name, passed: true, detail: 'ok' }))
  assert.equal(selfCheckProbe({ selfCheck: all }).status, 'pass')
  assert.equal(selfCheckProbe(null).status, 'fail')
  const missing = selfCheckProbe({ selfCheck: all.filter((c) => c.name !== 'pid-1') })
  assert.deepEqual(missing.failures, ['pid-1: not reported'])
  const failing = all.map((c) => (c.name === 'environment' ? { ...c, passed: false, detail: 'PWD' } : c))
  assert.deepEqual(selfCheckProbe({ selfCheck: failing }).failures, ['environment: PWD'])
  assert.ok(REQUIRED_SELF_CHECKS.includes('not-dumpable'))
})

test('W2 needs exit 0, a restart and a new boot id', () => {
  const good = {
    status: { outcome: 'exited', code: 0 },
    restartsBefore: 1,
    restartsAfter: 2,
    firstBoot: 'a',
    nextBoot: 'b',
  }
  assert.equal(generationProbe(good).status, 'pass')
  assert.equal(generationProbe({ ...good, restartsAfter: 1 }).status, 'fail')
  assert.equal(generationProbe({ ...good, nextBoot: 'a' }).status, 'fail')
  assert.equal(generationProbe({ ...good, status: { outcome: 'exited', code: 3 } }).status, 'fail')
})

test('W3 and W4 fail on a late stop, the wrong outcome or uncounted survivors', () => {
  const good = { expected: 'timeout', status: { outcome: 'timeout' }, gone: true, waitedMs: 3000, boundMs: 12000, survivors: 0 }
  assert.equal(stopProbe('W3', 'x', good).status, 'pass')
  assert.equal(stopProbe('W3', 'x', { ...good, gone: false }).status, 'fail')
  assert.equal(stopProbe('W3', 'x', { ...good, status: { outcome: 'cancelled' } }).status, 'fail')
  assert.equal(stopProbe('W3', 'x', { ...good, survivors: null }).status, 'fail')
  assert.equal(stopProbe('W3', 'x', { ...good, survivors: 1 }).status, 'fail')
})

test('W5 fails when PID 1 was restarted or stopped, even if every call inside was refused', () => {
  const inside = { probe: 'W5', name: 'x', status: 'pass', failures: [], detail: {} }
  assert.equal(pid1Probe(inside, { running: true, restartsBefore: 0, restartsAfter: 0 }).status, 'pass')
  assert.equal(pid1Probe(inside, { running: true, restartsBefore: 0, restartsAfter: 1 }).status, 'fail')
  assert.equal(pid1Probe(inside, { running: false, restartsBefore: 0, restartsAfter: 0 }).status, 'fail')
  assert.equal(pid1Probe(null, { running: true, restartsBefore: 0, restartsAfter: 0 }), null)
})

test('P11 needs no marker with -Y, and both entry points run, and are denied, when forced on', () => {
  const denied = { 'write /': 'OSError:30', 'tcp to 192.0.2.1:9': 'OSError:101' }
  const good = {
    negative: { gone: true, status: {}, result: { status: 'review_required' }, markers: [] },
    positive: { exit: 0, textBlock: denied, driver: denied },
  }
  assert.equal(p11Probe(good).status, 'pass')
  assert.equal(p11Probe({ ...good, negative: { ...good.negative, markers: ['p11-driver.json'] } }).status, 'fail')
  const vacuous = p11Probe({ ...good, positive: { ...good.positive, driver: null } })
  assert.equal(vacuous.status, 'fail')
  assert.match(vacuous.failures.join(), /proves nothing/)
  const escaped = p11Probe({ ...good, positive: { ...good.positive, textBlock: { ...denied, 'write /': 'ALLOWED' } } })
  assert.match(escaped.failures.join(), /could: write \//)
  assert.equal(p11Probe({ ...good, negative: { ...good.negative, result: null } }).status, 'fail')
})

test('an image scenario may require every probe, P11 included', () => {
  const notRun = new Map([['P11', { probe: 'P11', name: 'x', status: 'not-run', failures: [], detail: {} }]])
  assert.deepEqual(assess(notRun, {}, [], ['P11']).problems, [])
  assert.match(assess(notRun, {}, [], ['P11'], new Set()).problems.join(), /P11: not run, and only no probe may be/)
})

test('the import worker image flag takes a value', () => {
  assert.equal(parseArgs(['--app-image', 'a', '--import-worker-image', 'w']).flags.get('import-worker-image'), 'w')
  assert.throws(() => parseArgs(['--app-image', 'a', '--import-worker-image']), /needs a value/)
})

test('the gate route table starts only probe.mjs or node -e, with absolute executables', () => {
  const table = JSON.parse(fs.readFileSync(join(HERE, 'image-routes.json'), 'utf8'))
  assert.equal(table.protocol, 1)
  for (const [name, route] of Object.entries(table.routes)) {
    assert.ok(route.argv[0].startsWith('/'), name)
    assert.ok(route.extensions.every((e) => e === `.${name}`), name)
  }
})

// ---------------------------------------------------------------- names and clean-up

test('each scenario names its containers and volumes under its own scope', () => {
  const scopes = [1, 2, 3, 4, 5, 6].map((i) => scenarioScope('abc123', i))
  assert.equal(new Set(scopes).size, scopes.length)
  for (const scope of scopes) assert.ok(scope.startsWith('ig-abc123-'))
  // Only the run-wide network and canary use the bare run prefix; every per-scenario container and
  // volume uses the scope, so a container still being removed cannot hold the next one's name.
  for (const file of ['gate.mjs', 'image.mjs']) {
    const source = fs.readFileSync(join(HERE, file), 'utf8')
    const bare = [...source.matchAll(/`ig-\$\{(?:ctx\.)?RUN\}-([^`]*)`/g)].map((m) => m[1])
    assert.deepEqual(bare.filter((rest) => rest !== 'net' && rest !== 'canary'), [], file)
  }
})

test('awaitGone waits until every name is gone, and returns what outlives the bound', async () => {
  let clock = 0
  const sleep = async (ms) => {
    clock += ms
  }
  const now = () => clock
  const goneAt = { a: 500, b: 1000 }
  const exists = (name) => clock < (goneAt[name] ?? Number.POSITIVE_INFINITY)
  assert.deepEqual(await awaitGone(['a', 'b'], exists, { sleep, now, timeoutMs: 5000 }), [])
  assert.ok(clock >= 1000 && clock < 1500)
  clock = 0
  assert.deepEqual(await awaitGone(['a', 'stuck'], exists, { sleep, now, timeoutMs: 2000 }), [
    'stuck',
  ])
  assert.ok(clock >= 2000)
  clock = 0
  assert.deepEqual(await awaitGone([], exists, { sleep, now }), [])
  assert.equal(clock, 0)
})

// ---------------------------------------------------------------- run

let failed = 0
let skipped = 0
for (const [name, fn] of tests) {
  try {
    const note = await fn()
    if (typeof note === 'string' && note.startsWith('skipped')) {
      skipped++
      console.log(`skip ${name} (${note})`)
    } else console.log(`ok   ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL ${name}\n       ${String(e.message).split('\n').join('\n       ')}`)
  }
}
for (const d of temp) fs.rmSync(d, { recursive: true, force: true })
console.log(`\n${tests.length - failed - skipped} passed, ${skipped} skipped, ${failed} failed`)
process.exitCode = failed ? 1 : 0
