import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ImportQueue, type ReconcileReport } from '@pascal-app/mcp/imports/queue'
import {
  type CreatedImportJob,
  ImportUploadStore,
  type ReceivedUpload,
} from '@pascal-app/mcp/imports/upload'
import {
  type HostProcess,
  type ImportWorkerHandle,
  type ImportWorkerOverrides,
  launchImportWorker,
  startImportWorker,
} from './import-worker'

/**
 * The real loop, started through the hook, against a SQLite database in a temp directory: jobs
 * come in through the upload store as they do from the routes. The clock is shared and moved by
 * hand; the loop's own timers run for real, with a short poll.
 */

const MINUTE = 60_000
const HOUR = 60 * MINUTE

let dir = ''
let store: ImportUploadStore | null = null
let handle: ImportWorkerHandle | null = null

afterEach(async () => {
  await handle?.stop()
  handle = null
  store?.close()
  store = null
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = ''
})

async function setUp(overrides: ImportWorkerOverrides = {}, env: Record<string, string> = {}) {
  dir = mkdtempSync(join(tmpdir(), 'import-worker-'))
  const databasePath = join(dir, 'pascal.db')
  const clock = { now: Date.now() }
  const now = () => clock.now
  store = await ImportUploadStore.open({
    databasePath,
    now,
    sweepIntervalMs: 0,
    freeBytes: async () => 1024 ** 4,
  })
  const logs: string[] = []
  const start = () => {
    handle = startImportWorker({
      env: { PASCAL_DB_PATH: databasePath, ...env },
      holder: {},
      host: { on() {}, removeListener() {}, listenerCount: () => 0 } as unknown as HostProcess,
      log: (line) => logs.push(line),
      launch: (env, log) =>
        launchImportWorker(env, log, {
          queue: { now, ...overrides.queue },
          worker: { pollMs: 5, ...overrides.worker },
          slot: overrides.slot,
        }),
    })
    return handle?.ready
  }
  const inspect = () => new Database(databasePath, { readonly: true })
  return { databasePath, clock, store, logs, start, inspect }
}

const bytes = new TextEncoder().encode('glTF tiny body')
const sha256 = createHash('sha256').update(bytes).digest('hex')

async function declare(upload: ImportUploadStore) {
  const created = await upload.createImportJob({
    principal: 'admin',
    profile: 'balanced',
    files: [{ path: 'tiny.glb', role: 'primary', bytes: bytes.byteLength, sha256 }],
  })
  expect(created.ok).toBe(true)
  return created as CreatedImportJob
}

/** A job declared and uploaded through the store: it comes back `queued`. */
async function queuedJob(upload: ImportUploadStore) {
  const created = await declare(upload)
  const issued = created.uploads[0]
  if (!issued) throw new Error('no upload issued')
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
  const received = await upload.receiveUpload(issued.uploadId, issued.token, body, {
    contentLength: bytes.byteLength,
  })
  expect(received.ok && received.job.state).toBe('queued')
  return created
}

const attemptsOf = (db: Database, jobId: string) =>
  db.query('SELECT state, failure_code FROM import_attempts WHERE job_id = ?').all(jobId)

async function until(check: () => boolean, what: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('a queued job ends failed(isolation_unavailable), then retention releases its files', async () => {
  const { databasePath, clock, store, logs, start, inspect } = await setUp()
  const created = await declare(store)
  const upload = created.uploads[0]
  if (!upload) throw new Error('no upload issued')
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
  const received = (await store.receiveUpload(upload.uploadId, upload.token, body, {
    contentLength: bytes.byteLength,
  })) as ReceivedUpload
  expect(received.ok).toBe(true)
  expect(store.getImportJob(created.job.id)?.state).toBe('queued')
  const source = join(`${databasePath}.imports`, created.job.id, 'source', upload.fileId)
  expect(existsSync(source)).toBe(true)

  await start()
  expect(logs).toContain('started (one slot; conversion is disabled, so a queued job ends failed)')
  await until(() => store.getImportJob(created.job.id)?.state === 'failed', 'the job to fail')
  const failed = store.getImportJob(created.job.id)
  expect(failed?.error?.code).toBe('isolation_unavailable')
  const db = inspect()
  try {
    const attempts = db
      .query('SELECT number, state, failure_code FROM import_attempts WHERE job_id = ?')
      .all(created.job.id)
    expect(attempts).toEqual([
      { number: 1, state: 'failed', failure_code: 'isolation_unavailable' },
    ])
    // Kept for the retention period: the job can still be read, its source is still there.
    expect(existsSync(source)).toBe(true)

    clock.now += 24 * HOUR + MINUTE
    await until(() => store.getImportJob(created.job.id)?.state === 'expired', 'retention')
    await until(() => !existsSync(source), 'the source file to go')
    const files = db
      .query(`SELECT state FROM import_files WHERE job_id = ? AND role = 'source'`)
      .all(created.job.id)
    expect(files).toEqual([{ state: 'deleted' }])
  } finally {
    db.close()
  }
  // The report, and so its log line, comes once the whole reconcile has run. A day has passed,
  // so it is a full one.
  await until(
    () => logs.some((line) => line.startsWith('full reconcile: finished jobs expired 1, ')),
    'the reconcile log line',
  )
  expect(logs.join('\n')).not.toContain(dir)

  await handle?.stop()
  expect(logs.at(-1)).toBe('stopped')
})

test('the running reconciler expires an upload left past its expires_at', async () => {
  const reports: ReconcileReport[] = []
  const { clock, store, start } = await setUp({
    worker: { onReconcile: (report) => reports.push(report) },
  })
  const created = await declare(store)
  await start()
  await until(() => reports.length === 1, 'the first reconcile')
  expect(reports[0]?.scope).toBe('full')
  expect(store.getImportJob(created.job.id)?.state).toBe('uploading')

  // A minute on: the reconciler runs again, but the upload still has time.
  clock.now += MINUTE
  await until(() => reports.length === 2, 'the second reconcile')
  expect(reports[1]?.uploadsExpired).toEqual([])
  expect(store.getImportJob(created.job.id)?.state).toBe('uploading')

  clock.now = created.job.expiresAt + 1
  await until(() => reports.length === 3, 'the third reconcile')
  expect(reports[2]?.uploadsExpired).toEqual([created.job.id])
  const job = store.getImportJob(created.job.id)
  expect(job?.state).toBe('expired')
  expect(job?.files.map((file) => [file.state, file.upload?.state])).toEqual([
    ['deleted', 'expired'],
  ])
})

test('a conversion or slot setting it does not accept keeps the loop from starting, before the database opens', async () => {
  dir = mkdtempSync(join(tmpdir(), 'import-worker-'))
  const databasePath = join(dir, 'pascal.db')
  await expect(
    launchImportWorker({ PASCAL_DB_PATH: databasePath, PASCAL_IMPORT_CONVERSION: 'yes' }, () => {}),
  ).rejects.toMatchObject({ code: 'PASCAL_IMPORT_CONVERSION' })
  await expect(
    launchImportWorker(
      {
        PASCAL_DB_PATH: databasePath,
        PASCAL_IMPORT_CONVERSION: 'enabled',
        PASCAL_IMPORT_SLOT_IN: join(dir, 'in'),
      },
      () => {},
    ),
  ).rejects.toMatchObject({ code: 'PASCAL_IMPORT_SLOT_IN' })
  expect(existsSync(databasePath)).toBe(false)
})

test('conversion enabled without a slot: it starts, and a queued job still fails, saying why', async () => {
  const { store, logs, start } = await setUp({}, { PASCAL_IMPORT_CONVERSION: 'enabled' })
  const created = await queuedJob(store)
  await start()
  expect(logs).toContain(
    'started (one slot; conversion is enabled but no worker slot is configured, so a queued job ends failed)',
  )
  await until(() => store.getImportJob(created.job.id)?.state === 'failed', 'the job to fail')
  const failed = store.getImportJob(created.job.id)
  expect(failed?.error?.code).toBe('isolation_unavailable')
  expect(failed?.error?.detail).toContain('no worker slot is configured')
})

test('conversion enabled with a slot: the slot runner is used, and with no worker the job waits for none', async () => {
  const slots = mkdtempSync(join(tmpdir(), 'import-slot-'))
  mkdirSync(join(slots, 'in'))
  mkdirSync(join(slots, 'out'))
  try {
    const { store, logs, start } = await setUp(
      { slot: { readyTimeoutMs: 200, pollMs: 20 } },
      {
        PASCAL_IMPORT_CONVERSION: 'enabled',
        PASCAL_IMPORT_SLOT_IN: join(slots, 'in'),
        PASCAL_IMPORT_SLOT_OUT: join(slots, 'out'),
      },
    )
    const created = await queuedJob(store)
    await start()
    expect(logs).toContain('started (one slot; conversion is enabled, through worker slot 1)')
    await until(() => store.getImportJob(created.job.id)?.state === 'failed', 'the job to fail')
    const failed = store.getImportJob(created.job.id)
    // The slot runner published an epoch and waited for a worker generation that never came.
    expect(failed?.error?.code).toBe('isolation_unavailable')
    expect(failed?.error?.detail).toContain('no worker answered in slot 1')
    expect(existsSync(join(slots, 'in', 'epoch.json'))).toBe(true)
  } finally {
    rmSync(slots, { recursive: true, force: true })
  }
})

test('a stop during a reconcile claims nothing more', async () => {
  let stopped: Promise<void> | undefined
  let stopAsked = 0
  const { clock, store, logs, start, inspect } = await setUp({
    // The reconcile expires the abandoned upload below; the stop arrives in the middle of it.
    queue: {
      onStep: (step) => {
        if (step !== 'reconcile:upload-expired' || stopped) return
        stopAsked = Date.now()
        stopped = handle?.stop()
      },
    },
    worker: { pollMs: 5000 },
  })
  const abandoned = await declare(store)
  const queued = await queuedJob(store)
  clock.now = abandoned.job.expiresAt + 1
  await start()
  await until(() => stopped !== undefined, 'the reconcile to expire the upload')
  await stopped
  expect(Date.now() - stopAsked).toBeLessThan(1000)
  expect(logs.at(-1)).toBe('stopped')
  expect(store.getImportJob(abandoned.job.id)?.state).toBe('expired')
  expect(store.getImportJob(queued.job.id)?.state).toBe('queued')
  const db = inspect()
  try {
    expect(attemptsOf(db, queued.job.id)).toEqual([])
  } finally {
    db.close()
  }
})

test('an idle stop resolves at once instead of waiting out the poll', async () => {
  let stopped: Promise<void> | undefined
  let stopAsked = 0
  const { clock, store, logs, start } = await setUp({
    queue: {
      onStep: (step) => {
        if (step !== 'reconcile:upload-expired' || stopped) return
        stopAsked = Date.now()
        stopped = handle?.stop()
      },
    },
    worker: { pollMs: 5000 },
  })
  const abandoned = await declare(store)
  clock.now = abandoned.job.expiresAt + 1
  await start()
  await until(() => stopped !== undefined, 'the reconcile to expire the upload')
  await stopped
  // Before the fix the loop went on to wait out its 5 s poll, past the hook's 3 s budget.
  expect(Date.now() - stopAsked).toBeLessThan(1000)
  expect(logs.at(-1)).toBe('stopped')
})

test('one conversion slot: a live lease held by another process keeps the loop from claiming', async () => {
  const { databasePath, clock, store, logs, start, inspect } = await setUp()
  const first = await queuedJob(store)
  clock.now += 1000
  const second = await queuedJob(store)
  const other = await ImportQueue.open({ databasePath, now: () => clock.now })
  try {
    const claim = other.claimNext('other-process:1:abcd', 60_000, { reserveDisk: false })
    expect(claim.kind === 'claimed' && claim.lease.jobId).toBe(first.job.id)

    await start()
    await until(() => logs.some((line) => line.startsWith('started')), 'the start')
    // Dozens of polls go by; the slot stays taken, so the second job waits.
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(store.getImportJob(second.job.id)?.state).toBe('queued')
    const db = inspect()
    try {
      expect(attemptsOf(db, second.job.id)).toEqual([])
    } finally {
      db.close()
    }

    // Once the other attempt ends, the loop takes the second job.
    expect(other.cancel(first.job.id).ok).toBe(true)
    await until(() => store.getImportJob(second.job.id)?.state === 'failed', 'the second job')
    expect(store.getImportJob(second.job.id)?.error?.code).toBe('isolation_unavailable')
  } finally {
    other.close()
  }
})

test('stopping closes the database', async () => {
  const { databasePath, store: upload, logs, start } = await setUp()
  upload.close()
  store = null
  // Leaving WAL mode needs every other connection to the database closed.
  const leaveWal = () => {
    const db = new Database(databasePath)
    try {
      db.exec('PRAGMA busy_timeout = 0')
      return (db.query('PRAGMA journal_mode = DELETE').get() as { journal_mode: string })
        .journal_mode
    } catch (error) {
      return (error as { code?: string }).code ?? 'error'
    } finally {
      db.close()
    }
  }
  await start()
  await until(() => logs.some((line) => line.startsWith('started')), 'the start')
  expect(leaveWal()).not.toBe('delete')
  await handle?.stop()
  expect(logs.at(-1)).toBe('stopped')
  expect(leaveWal()).toBe('delete')
})
