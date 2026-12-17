import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { ReconcileReport } from '@pascal-app/mcp/imports/queue'
import {
  errorCode,
  errorSummary,
  type HostProcess,
  type LaunchImportWorker,
  nextRetryMs,
  type RunningImportWorker,
  reconcileSummary,
  startImportWorker,
} from './import-worker'

/** A stand-in for `process`: signals are emitted by hand, exits and kills recorded. */
class FakeHost extends EventEmitter {
  readonly pid = 4242
  readonly exits: (number | string | null | undefined)[] = []
  readonly kills: string[] = []
  kill(_pid: number, signal: string) {
    this.kills.push(signal)
  }
  exit = ((code?: number | string | null) => {
    this.exits.push(code)
  }) as HostProcess['exit']
}

/** A fake loop whose stop resolves only when the test says so. */
function fakeLoop() {
  let release = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  const calls = { launched: 0, stopped: 0 }
  const worker: RunningImportWorker = {
    stop: async () => {
      calls.stopped++
      await released
    },
  }
  const launch: LaunchImportWorker = async () => {
    calls.launched++
    return worker
  }
  return { launch, calls, release }
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

function start(extra: Parameters<typeof startImportWorker>[0] = {}) {
  const host = new FakeHost()
  const logs: string[] = []
  const holder = {}
  const loop = fakeLoop()
  const options = {
    env: {},
    host: host as unknown as HostProcess,
    holder,
    launch: loop.launch,
    log: (line: string) => logs.push(line),
    ...extra,
  }
  return { host, logs, holder, loop, options, handle: startImportWorker(options) }
}

describe('startImportWorker', () => {
  test('starts the loop once per process, however often the hook runs', async () => {
    const { loop, options, handle } = start()
    expect(handle).not.toBeNull()
    expect(startImportWorker(options)).toBe(handle)
    await handle?.ready
    expect(startImportWorker(options)).toBe(handle)
    expect(loop.calls.launched).toBe(1)
  })

  test('SIGTERM stops the loop, and Next’s exit waits until it has stopped', async () => {
    const host = new FakeHost()
    // Next's handler is registered before the hook runs and exits once its server has closed.
    host.on('SIGTERM', () => setTimeout(() => host.exit(143), 1))
    const { loop, logs, handle } = start({ host: host as unknown as HostProcess })
    await handle?.ready
    expect(host.listenerCount('SIGTERM')).toBe(2)

    host.emit('SIGTERM', 'SIGTERM')
    await tick(10)
    expect(loop.calls.stopped).toBe(1)
    expect(host.exits).toEqual([]) // Next asked to exit; the hook holds it
    expect(host.listenerCount('SIGTERM')).toBe(1)
    expect(host.listenerCount('SIGINT')).toBe(0)

    loop.release()
    await handle?.stop()
    await tick()
    expect(host.exits).toEqual([143])
    expect(host.kills).toEqual([])
    expect(logs).toContain('stopped')
  })

  test('with no other handler, the signal is raised again once the loop has stopped', async () => {
    const { host, loop, handle } = start()
    await handle?.ready
    host.emit('SIGINT', 'SIGINT')
    await tick()
    expect(host.kills).toEqual([])
    loop.release()
    await handle?.stop()
    await tick()
    expect(host.kills).toEqual(['SIGINT'])
    expect(host.exits).toEqual([])
  })

  test('a stop that outlasts the timeout lets the exit go ahead', async () => {
    const host = new FakeHost()
    host.on('SIGTERM', () => setTimeout(() => host.exit(143), 1))
    const { logs, handle } = start({ host: host as unknown as HostProcess, stopTimeoutMs: 20 })
    await handle?.ready
    host.emit('SIGTERM', 'SIGTERM')
    await tick(10)
    expect(host.exits).toEqual([])
    await handle?.stop()
    await tick()
    expect(host.exits).toEqual([143])
    expect(logs.at(-1)).toBe('still busy after 20 ms; exiting anyway (the next start reconciles)')
  })

  test('PASCAL_IMPORT_WORKER=off starts nothing and listens for nothing', () => {
    const { host, loop, logs, handle, options } = start({ env: { PASCAL_IMPORT_WORKER: 'off' } })
    expect(handle).toBeNull()
    expect(startImportWorker(options)).toBeNull()
    expect(loop.calls.launched).toBe(0)
    expect(host.listenerCount('SIGTERM')).toBe(0)
    expect(logs).toEqual(['off (PASCAL_IMPORT_WORKER=off)'])
  })

  test('a value it does not understand keeps it off, and says so', () => {
    const { loop, logs, handle } = start({ env: { PASCAL_IMPORT_WORKER: 'false' } })
    expect(handle).toBeNull()
    expect(loop.calls.launched).toBe(0)
    expect(logs).toEqual(['off: PASCAL_IMPORT_WORKER must be unset, "on" or "off"'])
  })

  test('nothing starts during next build', () => {
    const { loop, handle } = start({ env: { NEXT_PHASE: 'phase-production-build' } })
    expect(handle).toBeNull()
    expect(loop.calls.launched).toBe(0)
  })

  test('a failed start is logged by code, never thrown, and tried again', async () => {
    const loop = fakeLoop()
    let attempts = 0
    const launch: LaunchImportWorker = async (env, log) => {
      if (++attempts === 1)
        throw Object.assign(new Error('/data/pascal.db: database is locked'), {
          code: 'SQLITE_BUSY',
        })
      return loop.launch(env, log)
    }
    const { logs, handle } = start({ launch, retryMs: 10 })
    await handle?.ready
    expect(logs).toEqual(['not started (SQLITE_BUSY); trying again in 10 ms'])
    await tick(30)
    expect(loop.calls.launched).toBe(1)
    expect(logs.at(-1)).toStartWith('started')
    loop.release()
    await handle?.stop()
  })

  test('a start that keeps failing is tried again at doubling intervals, up to a cap', async () => {
    let attempts = 0
    const launch: LaunchImportWorker = async () => {
      attempts++
      throw new Error(
        'SQLite requires Bun or a Node runtime with node:sqlite support. Failed to open /data/pascal.db: unable to open database file',
      )
    }
    const { logs, handle } = start({ launch, retryMs: 5, maxRetryMs: 20 })
    const failures = () => logs.filter((line) => line.startsWith('not started'))
    for (let i = 0; i < 400 && failures().length < 5; i++) await tick(5)
    await handle?.stop()
    const reason = 'not started (unknown); trying again in'
    expect(failures().slice(0, 5)).toEqual([5, 10, 20, 20, 20].map((ms) => `${reason} ${ms} ms`))
    const after = attempts
    await tick(50)
    expect(attempts).toBe(after) // the stop cancelled the pending retry
  })

  test('the retry schedule doubles from the first wait to the cap', () => {
    const waits: number[] = []
    let wait: number | null = null
    for (let i = 0; i < 8; i++) {
      wait = nextRetryMs(wait, 60_000, 3_600_000)
      waits.push(wait)
    }
    expect(waits.map((ms) => ms / 60_000)).toEqual([1, 2, 4, 8, 16, 32, 60, 60])
  })

  test('a stop during the start stops the loop as soon as it has opened', async () => {
    const loop = fakeLoop()
    let open = () => {}
    const opened = new Promise<void>((resolve) => {
      open = resolve
    })
    const launch: LaunchImportWorker = async (env, log) => {
      await opened
      return loop.launch(env, log)
    }
    const { logs, handle } = start({ launch })
    loop.release()
    const stopped = handle?.stop()
    open()
    await stopped
    expect(loop.calls.stopped).toBe(1)
    expect(logs.some((line) => line.startsWith('started'))).toBe(false)
  })
})

describe('logging', () => {
  test('errors are logged by code only, never by message', () => {
    expect(errorCode(Object.assign(new Error('/data/x: gone'), { code: 'ENOENT' }))).toBe('ENOENT')
    expect(errorCode({ code: 'SQLITE_BUSY', errno: 5 })).toBe('SQLITE_BUSY')
    // node:sqlite adds SQLite's numeric result code.
    expect(errorCode({ code: 'ERR_SQLITE_ERROR', errcode: 5, errstr: 'database is locked' })).toBe(
      'ERR_SQLITE_ERROR 5',
    )
    expect(errorCode(new Error('start failed', { cause: { code: 'EACCES' } }))).toBe('EACCES')
    // No code anywhere: a fixed word, whatever the message holds.
    expect(errorCode(new Error('Failed to open /data/my: files'))).toBe('unknown')
    expect(errorCode(new Error('database is locked'))).toBe('unknown')
    expect(
      errorCode(
        new Error(
          'SQLite requires Bun or a Node runtime with node:sqlite support. Failed to open /data/pascal.db: unable to open database file',
        ),
      ),
    ).toBe('unknown')
    expect(errorCode(new TypeError('a path /data/secret'))).toBe('unknown')
    expect(errorCode(new Error('failed: /data/x', { cause: new Error('/data/y') }))).toBe('unknown')
    expect(errorCode({ code: 'not a code: /data/x' })).toBe('unknown')
    expect(errorCode('text')).toBe('unknown')
    expect(errorCode(null)).toBe('unknown')
  })

  test('reconcile errors keep the pass or the id and the code, not file names', () => {
    const job = 'a'.repeat(32)
    expect(errorSummary('leases: SQLITE_FULL')).toBe('leases SQLITE_FULL')
    expect(errorSummary('sweep: database or disk is full')).toBe('sweep error')
    expect(errorSummary(`job ${job}: EACCES`)).toBe(`${job} EACCES`)
    expect(errorSummary(`${job}/attempts/b/input/kitchencabinetsfinal.glb: EPERM`)).toBe(
      `${job} EPERM`,
    )
    expect(errorSummary('my house.glb/x: EPERM')).toBe('entry EPERM')
  })

  test('a quiet reconcile logs nothing; one that did work logs counts', () => {
    const quiet: ReconcileReport = {
      scope: 'recent',
      leasesRequeued: [],
      leasesFailed: [],
      staleAttempts: [],
      attemptLimitFailed: [],
      queuedTooLong: [],
      publishingRecovered: [],
      uploadsExpired: [],
      finishedExpired: [],
      filesReleased: 0,
      missingFiles: [],
      corruptFiles: [],
      jobsFailedForMissingFiles: [],
      removedFiles: 0,
      removedDirs: 0,
      reclaimedBytes: 0,
      unknownEntries: [],
      errors: [],
    }
    expect(reconcileSummary(quiet)).toBeNull()
    expect(
      reconcileSummary({
        ...quiet,
        scope: 'full',
        uploadsExpired: ['j1', 'j2'],
        filesReleased: 3,
        reclaimedBytes: 4096,
        errors: ['retention: SQLITE_BUSY'],
      }),
    ).toBe(
      'full reconcile: uploads expired 2, files released 3, bytes reclaimed 4096, errors 1 (retention SQLITE_BUSY)',
    )
  })
})
