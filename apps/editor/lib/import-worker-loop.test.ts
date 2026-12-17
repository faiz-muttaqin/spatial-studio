import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ReconcileReport } from '@pascal-app/mcp/imports/queue'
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

async function setUp(worker: ImportWorkerOverrides['worker'] = {}) {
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
      env: { PASCAL_DB_PATH: databasePath },
      holder: {},
      host: { on() {}, removeListener() {}, listenerCount: () => 0 } as unknown as HostProcess,
      log: (line) => logs.push(line),
      launch: (env, log) =>
        launchImportWorker(env, log, { queue: { now }, worker: { pollMs: 5, ...worker } }),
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
  const { clock, store, start } = await setUp({ onReconcile: (report) => reports.push(report) })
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

test('PASCAL_IMPORT_CONVERSION=enabled keeps the loop from starting, before the database opens', async () => {
  dir = mkdtempSync(join(tmpdir(), 'import-worker-'))
  const databasePath = join(dir, 'pascal.db')
  const env = { PASCAL_DB_PATH: databasePath, PASCAL_IMPORT_CONVERSION: 'enabled' }
  await expect(launchImportWorker(env, () => {})).rejects.toMatchObject({
    code: 'PASCAL_IMPORT_CONVERSION',
  })
  expect(existsSync(databasePath)).toBe(false)
})
