import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createManifest } from '@pascal-app/core/import-contract'
import { openSqliteDatabase, type SqliteDatabase } from '../../storage/sqlite-driver'
import { IMPORT_LIMITS, importsRoot, jobDir, sourcePath, stagingPath } from '../contract'
import {
  type CreatedImportJob,
  type FileDeclaration,
  ImportUploadStore,
  type ImportUploadStoreOptions,
  type IssuedUpload,
  openFileSink,
  type UploadFailure,
} from './store'

const KiB = 1024
const MiB = 1024 * KiB
const PLENTY = async () => 1024 * 1024 * MiB

let dir = ''
const open: ImportUploadStore[] = []
const inspectors: SqliteDatabase[] = []

afterEach(() => {
  for (const store of open.splice(0)) store.close()
  for (const db of inspectors.splice(0)) db.close()
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = ''
})

const databasePath = () => join(dir, 'pascal.db')

async function openStore(options: ImportUploadStoreOptions = {}) {
  if (!dir) dir = mkdtempSync(join(tmpdir(), 'imports-upload-'))
  const store = await ImportUploadStore.open({
    databasePath: databasePath(),
    freeBytes: PLENTY,
    log: () => {},
    ...options,
  })
  open.push(store)
  return store
}

async function inspect() {
  const db = await openSqliteDatabase(databasePath())
  db.exec('PRAGMA busy_timeout = 5000')
  inspectors.push(db)
  return db
}

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function bytesOf(n: number, seed = 1) {
  const bytes = new Uint8Array(n)
  for (let i = 0; i < n; i++) bytes[i] = (i * 31 + seed) & 255
  return bytes
}

/**
 * A request body that is pulled only when read (`highWaterMark: 0`), so `pulls` says whether the
 * receiver read anything. Options make it slow, stall, fail or wait on a gate.
 */
function feed(
  bytes: Uint8Array,
  options: {
    chunk?: number
    delayMs?: number
    errorAfter?: number
    stallAfter?: number
    gate?: Promise<void>
  } = {},
) {
  const chunk = options.chunk ?? 64 * KiB
  let offset = 0
  const state = { pulls: 0, cancelled: false }
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        state.pulls++
        if (options.errorAfter !== undefined && offset >= options.errorAfter) {
          controller.error(new Error('connection reset by peer'))
          return
        }
        if (options.stallAfter !== undefined && offset >= options.stallAfter)
          await new Promise(() => {})
        if (offset > 0 && options.gate) await options.gate
        if (options.delayMs) await sleep(options.delayMs)
        if (offset >= bytes.byteLength) {
          controller.close()
          return
        }
        controller.enqueue(bytes.slice(offset, offset + chunk))
        offset += chunk
      },
      cancel() {
        state.cancelled = true
      },
    },
    { highWaterMark: 0 },
  )
  return Object.assign(state, { stream })
}

function expectOk<T extends { ok: boolean }>(result: T | UploadFailure): T {
  if (!result.ok) throw new Error(`expected success, got ${JSON.stringify(result)}`)
  return result as T
}

const file = (path: string, bytes: Uint8Array, role: FileDeclaration['role'] = 'primary') => ({
  path,
  role,
  bytes: bytes.byteLength,
  sha256: sha(bytes),
})

async function createJob(store: ImportUploadStore, files: FileDeclaration[]) {
  return expectOk(
    await store.createImportJob({ principal: 'admin', profile: 'balanced', files }),
  ) as CreatedImportJob
}

const put = (store: ImportUploadStore, upload: IssuedUpload, bytes: Uint8Array) =>
  store.receiveUpload(upload.uploadId, upload.token, feed(bytes).stream, {
    contentLength: bytes.byteLength,
  })

const sessionState = async (uploadId: string) =>
  (
    (await inspect())
      .query(`SELECT state FROM import_upload_sessions WHERE id = ?`)
      .get(uploadId) as { state: string }
  ).state

const jobRow = async (jobId: string) =>
  (await inspect())
    .query(`SELECT state, version, manifest_sha256, error_code FROM import_jobs WHERE id = ?`)
    .get(jobId) as {
    state: string
    version: number
    manifest_sha256: string | null
    error_code: string | null
  }

const stagingFiles = (jobId: string) => {
  const staging = join(jobDir(importsRoot(databasePath()), jobId), 'staging')
  return existsSync(staging) ? readdirSync(staging) : []
}

describe('declaring a job', () => {
  test('stores the job, one file and one session per declaration, and only token hashes', async () => {
    const store = await openStore()
    const model = bytesOf(1000)
    const texture = bytesOf(200, 7)
    const created = await createJob(store, [
      file('model.blend', model),
      file('textures/wood.png', texture, 'dependency'),
    ])
    expect(created.job.id).toMatch(/^[0-9a-z]{16}$/)
    expect(created.uploads).toHaveLength(2)
    for (const upload of created.uploads) {
      expect(upload.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(upload.uploadId).toMatch(/^[0-9a-z]{16}$/)
      expect(upload.expiresAt - Date.now()).toBeLessThanOrEqual(IMPORT_LIMITS.uploadTokenTtlMs)
    }
    const db = await inspect()
    expect(db.query(`SELECT state, principal, profile FROM import_jobs`).all()).toEqual([
      { state: 'uploading', principal: 'admin', profile: 'balanced' },
    ])
    expect(
      db
        .query(`SELECT role, manifest_path, bytes, state FROM import_files ORDER BY manifest_path`)
        .all(),
    ).toEqual([
      { role: 'source', manifest_path: 'model.blend', bytes: 1000, state: 'staging' },
      { role: 'dependency', manifest_path: 'textures/wood.png', bytes: 200, state: 'staging' },
    ])
    const sessions = db
      .query(`SELECT token_sha256, state, max_bytes FROM import_upload_sessions`)
      .all() as { token_sha256: string; state: string; max_bytes: number }[]
    expect(sessions.map((s) => s.state)).toEqual(['open', 'open'])
    for (const upload of created.uploads)
      expect(sessions.map((s) => s.token_sha256)).toContain(
        createHash('sha256').update(upload.token).digest('hex'),
      )
  })

  test('refuses a bad declaration before storing anything', async () => {
    const store = await openStore()
    const ok = { path: 'model.blend', role: 'primary' as const, bytes: 10 }
    const cases: [unknown, string][] = [
      [[], 'invalid_request'],
      [[{ ...ok, path: '../escape.blend' }], 'invalid_path'],
      [[{ ...ok, path: '/abs.blend' }], 'invalid_path'],
      [[{ ...ok, path: 'a\\b.blend' }], 'invalid_path'],
      [[ok, { ...ok, path: 'MODEL.blend', role: 'dependency' }], 'path_collision'],
      [[ok, { ...ok, role: 'dependency' }], 'path_collision'],
      [[{ ...ok, role: 'dependency' }], 'primary_count'],
      [[ok, { ...ok, path: 'second.blend' }], 'primary_count'],
      [[{ ...ok, bytes: IMPORT_LIMITS.maxFileBytes + 1 }], 'file_too_large'],
      [
        [
          { ...ok, bytes: IMPORT_LIMITS.maxFileBytes },
          { path: 'tex.png', role: 'dependency', bytes: 1 },
        ],
        'job_too_large',
      ],
      [
        Array.from({ length: IMPORT_LIMITS.maxFilesPerJob + 1 }, (_, i) => ({
          path: `f${i}.bin`,
          role: i === 0 ? 'primary' : 'dependency',
          bytes: 1,
        })),
        'too_many_files',
      ],
      [[{ ...ok, sha256: 'not-a-hash' }], 'invalid_request'],
      [[{ ...ok, bytes: -1 }], 'invalid_request'],
      [[{ ...ok, extra: true }], 'invalid_request'],
    ]
    for (const [files, code] of cases) {
      const result = await store.createImportJob({
        principal: 'admin',
        profile: 'balanced',
        files: files as FileDeclaration[],
      })
      expect([JSON.stringify(files).slice(0, 60), result.ok ? 'ok' : result.code]).toEqual([
        JSON.stringify(files).slice(0, 60),
        code,
      ])
    }
    const badProfile = await store.createImportJob({
      principal: 'admin',
      profile: 'fastest' as 'balanced',
      files: [ok],
    })
    expect(badProfile).toMatchObject({ ok: false, code: 'invalid_request' })
    expect((await inspect()).query(`SELECT count(*) AS n FROM import_jobs`).get()).toEqual({ n: 0 })
  })
})

describe('streaming a file', () => {
  test('one file: verified, moved into source, and the job queued with its manifest hash', async () => {
    const store = await openStore()
    const model = bytesOf(300 * KiB)
    const created = await createJob(store, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    const result = expectOk(await put(store, upload, model))
    expect(result).toMatchObject({
      replay: false,
      upload: { uploadId: upload.uploadId, bytes: model.byteLength, sha256: sha(model) },
      job: { id: created.job.id, state: 'queued' },
    })
    const source = sourcePath(importsRoot(databasePath()), created.job.id, upload.fileId)
    expect(new Uint8Array(readFileSync(source))).toEqual(model)
    expect(statSync(source).mode & 0o222).toBe(0)
    expect(stagingFiles(created.job.id)).toEqual([])
    const manifest = await createManifest([
      { path: 'model.blend', role: 'primary', bytes: model.byteLength, sha256: sha(model) },
    ])
    expect(await jobRow(created.job.id)).toEqual({
      state: 'queued',
      version: 3,
      manifest_sha256: manifest.manifestSha256,
      error_code: null,
    })
    expect(await sessionState(upload.uploadId)).toBe('complete')
  })

  test('several files in any order: queued only after the last, with every entry in the manifest', async () => {
    const store = await openStore()
    const model = bytesOf(100 * KiB)
    const wood = bytesOf(20 * KiB, 3)
    const stone = bytesOf(30 * KiB, 5)
    const created = await createJob(store, [
      file('model.blend', model),
      { path: 'tex/wood.png', role: 'dependency', bytes: wood.byteLength },
      file('tex/stone.png', stone, 'dependency'),
    ])
    const [m, w, s] = created.uploads as [IssuedUpload, IssuedUpload, IssuedUpload]
    expect(expectOk(await put(store, s, stone)).job.state).toBe('uploading')
    expect(expectOk(await put(store, m, model)).job.state).toBe('uploading')
    expect((await jobRow(created.job.id)).manifest_sha256).toBeNull()
    expect(expectOk(await put(store, w, wood)).job.state).toBe('queued')
    const manifest = await createManifest([
      { path: 'model.blend', role: 'primary', bytes: model.byteLength, sha256: sha(model) },
      { path: 'tex/wood.png', role: 'dependency', bytes: wood.byteLength, sha256: sha(wood) },
      { path: 'tex/stone.png', role: 'dependency', bytes: stone.byteLength, sha256: sha(stone) },
    ])
    expect((await jobRow(created.job.id)).manifest_sha256).toBe(manifest.manifestSha256)
    const view = store.getImportJob(created.job.id)
    expect(view?.files.map((f) => [f.path, f.state, f.sha256])).toEqual([
      ['model.blend', 'present', sha(model)],
      ['tex/stone.png', 'present', sha(stone)],
      ['tex/wood.png', 'present', sha(wood)],
    ])
  })

  test('a slow client that keeps sending still completes', async () => {
    const store = await openStore({ idleTimeoutMs: 1000 })
    const model = bytesOf(64 * KiB)
    const created = await createJob(store, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    const body = feed(model, { chunk: 8 * KiB, delayMs: 40 })
    const result = await store.receiveUpload(upload.uploadId, upload.token, body.stream)
    expect(expectOk(result).job.state).toBe('queued')
    expect(body.pulls).toBeGreaterThanOrEqual(8)
  })

  test('a body of the exact size without Content-Length completes', async () => {
    const store = await openStore()
    const model = bytesOf(10 * KiB)
    const created = await createJob(store, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    const result = await store.receiveUpload(upload.uploadId, upload.token, feed(model).stream)
    expect(expectOk(result).upload.bytes).toBe(model.byteLength)
  })

  test('an empty file arrives with no body at all', async () => {
    const store = await openStore()
    const created = await createJob(store, [{ path: 'empty.obj', role: 'primary', bytes: 0 }])
    const upload = created.uploads[0] as IssuedUpload
    const result = await store.receiveUpload(upload.uploadId, upload.token, null, {
      contentLength: 0,
    })
    expect(expectOk(result).upload.sha256).toBe(sha(new Uint8Array()))
  })
})

describe('capabilities', () => {
  test('a wrong token, another upload’s token or an unknown upload reads nothing', async () => {
    const store = await openStore()
    const a = bytesOf(1000)
    const b = bytesOf(500, 2)
    const created = await createJob(store, [file('a.blend', a), file('b.png', b, 'dependency')])
    const [ua, ub] = created.uploads as [IssuedUpload, IssuedUpload]
    const attempts: [string, string, string][] = [
      [ua.uploadId, 'x'.repeat(43), 'invalid_token'],
      [ua.uploadId, '', 'invalid_token'],
      [ua.uploadId, `${ua.token}x`, 'invalid_token'],
      [ua.uploadId, ub.token, 'invalid_token'],
      ['zzzzzzzzzzzzzzzz', ua.token, 'not_found'],
      ['../../etc/passwd', ua.token, 'not_found'],
    ]
    for (const [uploadId, token, code] of attempts) {
      const body = feed(a)
      const result = await store.receiveUpload(uploadId, token, body.stream)
      expect(result).toMatchObject({ ok: false, code })
      expect(body.pulls).toBe(0)
    }
    expect(await sessionState(ua.uploadId)).toBe('open')
    expect(stagingFiles(created.job.id)).toEqual([])
    expectOk(await put(store, ua, a))
  })

  test('an expired token is refused and the owner can issue a new one', async () => {
    let clock = Date.now()
    const store = await openStore({ now: () => clock })
    const model = bytesOf(1000)
    const created = await createJob(store, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    clock += IMPORT_LIMITS.uploadTokenTtlMs + 1
    const body = feed(model)
    expect(await store.receiveUpload(upload.uploadId, upload.token, body.stream)).toMatchObject({
      ok: false,
      code: 'token_expired',
    })
    expect(body.pulls).toBe(0)
    expect(await sessionState(upload.uploadId)).toBe('expired')
    const fresh = expectOk({
      ok: true,
      ...(await store.reissueUpload(created.job.id, upload.fileId)),
    })
    expect(fresh.token).not.toBe(upload.token)
    expect(fresh.expiresAt).toBe(clock + IMPORT_LIMITS.uploadTokenTtlMs)
    expect(expectOk(await put(store, fresh as IssuedUpload, model)).job.state).toBe('queued')
  })

  test('a completed upload answers a repeat with its recorded result and writes nothing', async () => {
    const store = await openStore()
    const model = bytesOf(2000)
    const created = await createJob(store, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    const first = expectOk(await put(store, upload, model))
    const source = sourcePath(importsRoot(databasePath()), created.job.id, upload.fileId)
    const before = statSync(source)
    const version = (await jobRow(created.job.id)).version
    const repeat = feed(bytesOf(2000, 9))
    const second = expectOk(await store.receiveUpload(upload.uploadId, upload.token, repeat.stream))
    expect(second).toEqual({ ...first, replay: true })
    expect(repeat.pulls).toBe(0)
    const after = statSync(source)
    expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs])
    expect((await jobRow(created.job.id)).version).toBe(version)
    // A wrong token still gets nothing, even for a finished upload.
    expect(
      await store.receiveUpload(upload.uploadId, 'y'.repeat(43), feed(model).stream),
    ).toMatchObject({ ok: false, code: 'invalid_token' })
  })
})

describe('limits', () => {
  test('a declared Content-Length over the limit is refused before a byte is read', async () => {
    const store = await openStore()
    const model = bytesOf(1000)
    const created = await createJob(store, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    const body = feed(bytesOf(2000))
    const result = await store.receiveUpload(upload.uploadId, upload.token, body.stream, {
      contentLength: IMPORT_LIMITS.maxFileBytes + 1,
    })
    expect(result).toMatchObject({ ok: false, code: 'too_large' })
    expect(body.pulls).toBe(0)
    expect(body.cancelled).toBe(true)
    // Nothing was consumed, so the same capability still works.
    expect(await sessionState(upload.uploadId)).toBe('open')
    const short = feed(model)
    expect(
      await store.receiveUpload(upload.uploadId, upload.token, short.stream, {
        contentLength: 999,
      }),
    ).toMatchObject({ ok: false, code: 'length_mismatch' })
    expect(short.pulls).toBe(0)
    expectOk(await put(store, upload, model))
  })

  test('a body that runs past its size without Content-Length is stopped and removed', async () => {
    const store = await openStore()
    const model = bytesOf(100 * KiB)
    const created = await createJob(store, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    const body = feed(bytesOf(10 * MiB), { chunk: 16 * KiB })
    const result = await store.receiveUpload(upload.uploadId, upload.token, body.stream)
    expect(result).toMatchObject({ ok: false, code: 'too_large' })
    // Stopped at the limit: about 100 KiB of 10 MiB was pulled.
    expect(body.pulls).toBeLessThanOrEqual(8)
    expect(stagingFiles(created.job.id)).toEqual([])
    expect(await sessionState(upload.uploadId)).toBe('failed')
    // A failed session is closed for good: the token cannot be retried.
    expect(await put(store, upload, model)).toMatchObject({ ok: false, code: 'upload_closed' })
  })

  test('a Content-Length that understates the body does not let more through', async () => {
    const store = await openStore()
    const model = bytesOf(50 * KiB)
    const created = await createJob(store, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    const result = await store.receiveUpload(
      upload.uploadId,
      upload.token,
      feed(bytesOf(80 * KiB)).stream,
      { contentLength: model.byteLength },
    )
    expect(result).toMatchObject({ ok: false, code: 'too_large' })
    expect(stagingFiles(created.job.id)).toEqual([])
  })

  test('a body that ends short is not accepted', async () => {
    const store = await openStore()
    const model = bytesOf(50 * KiB)
    const created = await createJob(store, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    const result = await store.receiveUpload(
      upload.uploadId,
      upload.token,
      feed(model.slice(0, 40 * KiB)).stream,
    )
    expect(result).toMatchObject({ ok: false, code: 'length_mismatch' })
    expect(stagingFiles(created.job.id)).toEqual([])
    expect(await sessionState(upload.uploadId)).toBe('failed')
  })

  test('a SHA-256 mismatch is not accepted and leaves nothing in source', async () => {
    const store = await openStore()
    const model = bytesOf(50 * KiB)
    const created = await createJob(store, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    const tampered = model.slice()
    tampered[100] = (tampered[100] as number) ^ 1
    const result = await put(store, upload, tampered)
    expect(result).toMatchObject({ ok: false, code: 'sha256_mismatch' })
    expect(stagingFiles(created.job.id)).toEqual([])
    expect(existsSync(sourcePath(importsRoot(databasePath()), created.job.id, upload.fileId))).toBe(
      false,
    )
    expect(await sessionState(upload.uploadId)).toBe('failed')
    expect((await jobRow(created.job.id)).state).toBe('uploading')
  })
})

describe('broken connections', () => {
  test('a client that disconnects mid-body leaves no partial file and a failed session', async () => {
    const store = await openStore()
    const model = bytesOf(200 * KiB)
    const created = await createJob(store, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    const result = await store.receiveUpload(
      upload.uploadId,
      upload.token,
      feed(model, { chunk: 32 * KiB, errorAfter: 96 * KiB }).stream,
      { contentLength: model.byteLength },
    )
    expect(result).toMatchObject({ ok: false, code: 'aborted' })
    expect(stagingFiles(created.job.id)).toEqual([])
    expect(await sessionState(upload.uploadId)).toBe('failed')
    expect(store.getImportJob(created.job.id)?.files[0]?.upload).toMatchObject({
      state: 'failed',
      receivedBytes: 96 * KiB,
    })
    // The old token stays dead; the owner issues a new one.
    expect(await put(store, upload, model)).toMatchObject({ ok: false, code: 'upload_closed' })
    const fresh = (await store.reissueUpload(created.job.id, upload.fileId)) as IssuedUpload
    expect(expectOk(await put(store, fresh, model)).job.state).toBe('queued')
  })

  test('an aborted request signal stops the receive the same way', async () => {
    const store = await openStore()
    const model = bytesOf(200 * KiB)
    const created = await createJob(store, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    const controller = new AbortController()
    const pending = store.receiveUpload(
      upload.uploadId,
      upload.token,
      feed(model, { chunk: 16 * KiB, delayMs: 20 }).stream,
      { signal: controller.signal },
    )
    await sleep(70)
    controller.abort()
    expect(await pending).toMatchObject({ ok: false, code: 'aborted' })
    expect(stagingFiles(created.job.id)).toEqual([])
    expect(await sessionState(upload.uploadId)).toBe('failed')
  })

  test('a client that stops sending is dropped after the idle timeout', async () => {
    const store = await openStore({ idleTimeoutMs: 150 })
    const model = bytesOf(100 * KiB)
    const created = await createJob(store, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    const body = feed(model, { chunk: 16 * KiB, stallAfter: 32 * KiB })
    const started = Date.now()
    const result = await store.receiveUpload(upload.uploadId, upload.token, body.stream)
    expect(result).toMatchObject({ ok: false, code: 'stalled' })
    expect(Date.now() - started).toBeLessThan(2000)
    expect(body.cancelled).toBe(true)
    expect(stagingFiles(created.job.id)).toEqual([])
    expect(await sessionState(upload.uploadId)).toBe('failed')
  })
})

describe('concurrency', () => {
  test('files of one job arriving at once all land, and the job is queued exactly once', async () => {
    // Room for all six at once: the cap on bodies in flight has its own test.
    const store = await openStore({ maxActiveUploads: 6 })
    const parts = Array.from({ length: 6 }, (_, i) => bytesOf((20 + i) * KiB, i))
    const created = await createJob(
      store,
      parts.map((bytes, i) => file(`part-${i}.bin`, bytes, i === 0 ? 'primary' : 'dependency')),
    )
    const results = await Promise.all(
      created.uploads.map((upload, i) =>
        store.receiveUpload(
          upload.uploadId,
          upload.token,
          feed(parts[i] as Uint8Array, { chunk: 4 * KiB, delayMs: 2 }).stream,
        ),
      ),
    )
    expect(results.every((r) => r.ok)).toBe(true)
    // uploading (1) -> validating (2) -> queued (3): one handoff, no repeat.
    expect(await jobRow(created.job.id)).toMatchObject({ state: 'queued', version: 3 })
    const queued = results.filter((r) => r.ok && r.job.state === 'queued')
    expect(queued.length).toBeGreaterThanOrEqual(1)
  })

  test('two requests racing for one capability: one receives, the other is refused', async () => {
    const store = await openStore()
    const model = bytesOf(64 * KiB)
    const created = await createJob(store, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    let open!: () => void
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    const first = store.receiveUpload(
      upload.uploadId,
      upload.token,
      feed(model, { chunk: 16 * KiB, gate }).stream,
    )
    await sleep(20)
    const rival = feed(model)
    const second = await store.receiveUpload(upload.uploadId, upload.token, rival.stream)
    expect(second).toMatchObject({ ok: false, code: 'upload_in_progress' })
    expect(rival.pulls).toBe(0)
    expect(await store.reissueUpload(created.job.id, upload.fileId)).toMatchObject({
      ok: false,
      code: 'upload_in_progress',
    })
    open()
    expect(expectOk(await first).replay).toBe(false)
    expect(expectOk(await put(store, upload, model)).replay).toBe(true)
  })

  test('two stores on one database cannot both claim a capability', async () => {
    const a = await openStore()
    const b = await openStore()
    const model = bytesOf(32 * KiB)
    const created = await createJob(a, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    const results = await Promise.all([
      a.receiveUpload(upload.uploadId, upload.token, feed(model, { delayMs: 5 }).stream),
      b.receiveUpload(upload.uploadId, upload.token, feed(model, { delayMs: 5 }).stream),
    ])
    const outcomes = results.map((r) => (r.ok ? (r.replay ? 'replay' : 'received') : r.code))
    expect(outcomes.filter((o) => o === 'received')).toHaveLength(1)
    // The loser either finds the body still arriving or, if it lost the claim late, the result.
    expect(['upload_in_progress', 'replay']).toContain(
      outcomes.find((o) => o !== 'received') as string,
    )
    expect(await jobRow(created.job.id)).toMatchObject({ state: 'queued', version: 3 })
  })

  test('a reissue sees a file another process finished just before it, and keeps it', async () => {
    const mcp = await openStore()
    const editor = await openStore()
    const model = bytesOf(32 * KiB)
    const texture = bytesOf(4 * KiB, 9)
    const created = await createJob(mcp, [
      file('model.blend', model),
      file('textures/wood.png', texture, 'dependency'),
    ])
    const [modelUpload, textureUpload] = created.uploads as [IssuedUpload, IssuedUpload]
    const other = await inspect()
    // The editor's commit for the model (the bytes in source/, the row `present`, the session
    // `complete`) lands at the last moment before the reissue's transaction begins: before this
    // fix, after its checks, so the reissue went on to delete the verified file.
    const db = (mcp as unknown as { db: SqliteDatabase }).db
    const exec = db.exec.bind(db)
    let armed = true
    db.exec = (sql: string) => {
      if (armed && sql === 'BEGIN IMMEDIATE') {
        armed = false
        const source = sourcePath(importsRoot(databasePath()), created.job.id, modelUpload.fileId)
        mkdirSync(dirname(source), { recursive: true })
        writeFileSync(source, model, { mode: 0o444 })
        const now = Date.now()
        other
          .query(
            `UPDATE import_files SET state = 'present', sha256 = ?, updated_at = ? WHERE id = ?`,
          )
          .run(sha(model), now, modelUpload.fileId)
        other
          .query(
            `UPDATE import_upload_sessions SET state = 'complete', received_bytes = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(model.byteLength, now, modelUpload.uploadId)
      }
      exec(sql)
    }

    expect(await mcp.reissueUpload(created.job.id, modelUpload.fileId)).toMatchObject({
      ok: false,
      code: 'file_present',
    })
    expect(armed).toBe(false)
    expect(
      readFileSync(sourcePath(importsRoot(databasePath()), created.job.id, modelUpload.fileId)),
    ).toEqual(Buffer.from(model))
    expect(await sessionState(modelUpload.uploadId)).toBe('complete')
    // The job still completes: validation reads the model back from source/.
    expectOk(await put(editor, textureUpload, texture))
    expect(await jobRow(created.job.id)).toMatchObject({ state: 'queued', error_code: null })
  })
})

describe('disk space', () => {
  test('too little free space refuses before reading', async () => {
    const model = bytesOf(1000)
    const store = await openStore({ freeBytes: async () => 64 * MiB })
    const created = await createJob(store, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    const body = feed(model)
    expect(await store.receiveUpload(upload.uploadId, upload.token, body.stream)).toMatchObject({
      ok: false,
      code: 'insufficient_storage',
    })
    expect(body.pulls).toBe(0)
    expect(await sessionState(upload.uploadId)).toBe('open')
  })

  test('two bodies cannot both spend the same free space', async () => {
    const size = 100 * KiB
    const store = await openStore({ freeBytes: async () => 64 * MiB + size + KiB })
    const a = bytesOf(size)
    const b = bytesOf(size, 2)
    const created = await createJob(store, [file('a.bin', a), file('b.bin', b, 'dependency')])
    const [ua, ub] = created.uploads as [IssuedUpload, IssuedUpload]
    let open!: () => void
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    const first = store.receiveUpload(ua.uploadId, ua.token, feed(a, { gate }).stream)
    await sleep(20)
    expect(await put(store, ub, b)).toMatchObject({ ok: false, code: 'insufficient_storage' })
    open()
    expectOk(await first)
    // The reservation is released once the first body is in.
    expectOk(await put(store, ub, b))
  })

  test('ENOSPC while writing fails cleanly and removes the partial file', async () => {
    let writes = 0
    const store = await openStore({
      openSink: async (path) => {
        const real = await openFileSink(path)
        return {
          ...real,
          async write(chunk) {
            if (++writes > 2) {
              const error = new Error('no space left on device') as NodeJS.ErrnoException
              error.code = 'ENOSPC'
              throw error
            }
            await real.write(chunk)
          },
        }
      },
    })
    const model = bytesOf(256 * KiB)
    const created = await createJob(store, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    const result = await store.receiveUpload(
      upload.uploadId,
      upload.token,
      feed(model, { chunk: 32 * KiB }).stream,
    )
    expect(result).toMatchObject({ ok: false, code: 'insufficient_storage' })
    expect(stagingFiles(created.job.id)).toEqual([])
    expect(await sessionState(upload.uploadId)).toBe('failed')
    expect((await jobRow(created.job.id)).state).toBe('uploading')
  })
})

describe('handoff and recovery', () => {
  test('a validation that did not finish is completed by recover(), once', async () => {
    const store = await openStore()
    const model = bytesOf(4 * KiB)
    const created = await createJob(store, [file('model.blend', model)])
    expectOk(await put(store, created.uploads[0] as IssuedUpload, model))
    const queued = await jobRow(created.job.id)
    // Where a refused write after the last file leaves a job: validating, no hash yet.
    const db = await inspect()
    db.query(
      `UPDATE import_jobs SET state = 'validating', manifest_sha256 = NULL, version = 2 WHERE id = ?`,
    ).run(created.job.id)
    await store.recover()
    expect(await jobRow(created.job.id)).toEqual(queued)
    await store.recover()
    expect(await jobRow(created.job.id)).toEqual(queued)
  })

  test('the sweep finishes a stuck validation without a restart', async () => {
    const store = await openStore({ sweepIntervalMs: 40 })
    const model = bytesOf(4 * KiB)
    const created = await createJob(store, [file('model.blend', model)])
    expectOk(await put(store, created.uploads[0] as IssuedUpload, model))
    const { manifest_sha256 } = await jobRow(created.job.id)
    ;(await inspect())
      .query(`UPDATE import_jobs SET state = 'validating', manifest_sha256 = NULL WHERE id = ?`)
      .run(created.job.id)
    await sleep(200)
    expect(await jobRow(created.job.id)).toMatchObject({ state: 'queued', manifest_sha256 })
  })

  test('a job left in validating is queued on the next open', async () => {
    const store = await openStore()
    const model = bytesOf(4 * KiB)
    const created = await createJob(store, [file('model.blend', model)])
    expectOk(await put(store, created.uploads[0] as IssuedUpload, model))
    const { manifest_sha256 } = await jobRow(created.job.id)
    ;(await inspect())
      .query(`UPDATE import_jobs SET state = 'validating', manifest_sha256 = NULL WHERE id = ?`)
      .run(created.job.id)
    await openStore()
    expect(await jobRow(created.job.id)).toMatchObject({ state: 'queued', manifest_sha256 })
  })

  test('a source file missing or changed on disk fails the job with a code', async () => {
    for (const damage of ['delete', 'rewrite'] as const) {
      const store = await openStore()
      const model = bytesOf(4 * KiB)
      const created = await createJob(store, [file('model.blend', model)])
      const upload = created.uploads[0] as IssuedUpload
      expectOk(await put(store, upload, model))
      const source = sourcePath(importsRoot(databasePath()), created.job.id, upload.fileId)
      if (damage === 'delete') rmSync(source)
      else {
        // Same size, different bytes: only reading the file back catches it.
        chmodSync(source, 0o644)
        writeFileSync(source, bytesOf(4 * KiB, 99))
      }
      ;(await inspect())
        .query(`UPDATE import_jobs SET state = 'validating', manifest_sha256 = NULL WHERE id = ?`)
        .run(created.job.id)
      await store.recover()
      expect([damage, await jobRow(created.job.id)]).toMatchObject([
        damage,
        { state: 'failed', manifest_sha256: null, error_code: 'manifest_mismatch' },
      ])
    }
  })

  test('a receiver that died mid-body is failed on the next open and its partial removed', async () => {
    let clock = Date.now()
    const store = await openStore({ now: () => clock, idleTimeoutMs: 1000 })
    const model = bytesOf(4 * KiB)
    const created = await createJob(store, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    ;(await inspect())
      .query(`UPDATE import_upload_sessions SET state = 'receiving', updated_at = ? WHERE id = ?`)
      .run(clock, upload.uploadId)
    const staging = stagingPath(importsRoot(databasePath()), created.job.id, upload.fileId)
    await Bun.write(staging, 'partial')
    clock += 10_000
    await openStore({ now: () => clock, idleTimeoutMs: 1000 })
    expect(await sessionState(upload.uploadId)).toBe('failed')
    expect(existsSync(staging)).toBe(false)
    const fresh = (await store.reissueUpload(created.job.id, upload.fileId)) as IssuedUpload
    expect(expectOk(await put(store, fresh, model)).job.state).toBe('queued')
  })
})

describe('cancel', () => {
  test('cancelling stops a body mid-stream, closes every session and deletes the files', async () => {
    const store = await openStore()
    const a = bytesOf(32 * KiB)
    const b = bytesOf(200 * KiB, 4)
    const created = await createJob(store, [file('a.bin', a), file('b.bin', b, 'dependency')])
    const [ua, ub] = created.uploads as [IssuedUpload, IssuedUpload]
    expectOk(await put(store, ua, a))
    const pending = store.receiveUpload(
      ub.uploadId,
      ub.token,
      feed(b, { chunk: 16 * KiB, delayMs: 20 }).stream,
    )
    await sleep(60)
    expect(await store.cancelImportJob(created.job.id)).toEqual({
      ok: true,
      job: { id: created.job.id, state: 'cancelled' },
    })
    expect(await pending).toMatchObject({ ok: false, code: 'job_not_uploading' })
    expect(existsSync(jobDir(importsRoot(databasePath()), created.job.id))).toBe(false)
    const db = await inspect()
    expect(
      db.query(`SELECT DISTINCT state FROM import_files WHERE job_id = ?`).all(created.job.id),
    ).toEqual([{ state: 'deleted' }])
    expect(await sessionState(ub.uploadId)).toBe('cancelled')
    expect((await jobRow(created.job.id)).state).toBe('cancelled')
    // Idempotent, and nothing more can arrive.
    expect(expectOk(await store.cancelImportJob(created.job.id)).job.state).toBe('cancelled')
    expect(await store.reissueUpload(created.job.id, ub.fileId)).toMatchObject({
      ok: false,
      code: 'job_not_uploading',
    })
  })

  test('a cancel that lands while a receiver sets up leaves no folders behind', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const store = await openStore({
      openSink: async (path) => {
        await gate
        // As a receiver whose folders were made after the cancel removed them.
        mkdirSync(dirname(path), { recursive: true })
        return openFileSink(path)
      },
    })
    const model = bytesOf(8 * KiB)
    const created = await createJob(store, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    const body = feed(model)
    const pending = store.receiveUpload(upload.uploadId, upload.token, body.stream)
    await sleep(20)
    expectOk(await store.cancelImportJob(created.job.id))
    release()
    expect(await pending).toMatchObject({ ok: false, code: 'job_not_uploading' })
    expect(body.pulls).toBe(0)
    expect(existsSync(jobDir(importsRoot(databasePath()), created.job.id))).toBe(false)
  })

  test('a cancel from another process stops a receiver at its next progress report', async () => {
    let clock = Date.now()
    // Every reading of this clock is two seconds on, so each chunk reports progress.
    const a = await openStore({ now: () => (clock += 2000) })
    const b = await openStore()
    const model = bytesOf(256 * KiB)
    const created = await createJob(a, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    const body = feed(model, { chunk: 16 * KiB, delayMs: 15 })
    const pending = a.receiveUpload(upload.uploadId, upload.token, body.stream)
    await sleep(50)
    expectOk(await b.cancelImportJob(created.job.id))
    expect(await pending).toMatchObject({ ok: false, code: 'upload_closed' })
    expect(body.pulls).toBeLessThan(16)
    expect(existsSync(jobDir(importsRoot(databasePath()), created.job.id))).toBe(false)
  })

  test('a removal that failed is finished by a repeat cancel or by recover()', async () => {
    const store = await openStore()
    const model = bytesOf(1000)
    for (const finish of ['cancel', 'recover'] as const) {
      const created = await createJob(store, [file('model.blend', model)])
      expectOk(await store.cancelImportJob(created.job.id))
      const leftover = join(jobDir(importsRoot(databasePath()), created.job.id), 'source')
      mkdirSync(leftover, { recursive: true })
      writeFileSync(join(leftover, 'stray'), 'x')
      if (finish === 'cancel') expectOk(await store.cancelImportJob(created.job.id))
      else await store.recover()
      expect([finish, existsSync(dirname(leftover))]).toEqual([finish, false])
    }
  })

  test('a queued job is the queue’s to cancel', async () => {
    const store = await openStore()
    const model = bytesOf(1000)
    const created = await createJob(store, [file('model.blend', model)])
    expectOk(await put(store, created.uploads[0] as IssuedUpload, model))
    expect(await store.cancelImportJob(created.job.id)).toEqual({
      ok: false,
      code: 'not_cancellable',
      detail: 'queued',
    })
    expect(await store.cancelImportJob('zzzzzzzzzzzzzzzz')).toMatchObject({ code: 'not_found' })
  })
})

describe('leftovers and passing faults', () => {
  test('a file a crash left in source/ before its commit is removed by a reissue', async () => {
    const store = await openStore()
    const model = bytesOf(4 * KiB)
    const created = await createJob(store, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    const source = sourcePath(importsRoot(databasePath()), created.job.id, upload.fileId)
    mkdirSync(dirname(source), { recursive: true })
    writeFileSync(source, 'renamed but never committed')
    const fresh = (await store.reissueUpload(created.job.id, upload.fileId)) as IssuedUpload
    expect(existsSync(source)).toBe(false)
    expect(expectOk(await put(store, fresh, model)).job.state).toBe('queued')
  })

  test('a file a crash left in source/ is removed by the sweep with its dead session', async () => {
    let clock = Date.now()
    const store = await openStore({ now: () => clock, idleTimeoutMs: 1000 })
    const model = bytesOf(4 * KiB)
    const created = await createJob(store, [file('model.blend', model)])
    const upload = created.uploads[0] as IssuedUpload
    ;(await inspect())
      .query(`UPDATE import_upload_sessions SET state = 'receiving', updated_at = ? WHERE id = ?`)
      .run(clock, upload.uploadId)
    const source = sourcePath(importsRoot(databasePath()), created.job.id, upload.fileId)
    mkdirSync(dirname(source), { recursive: true })
    writeFileSync(source, 'renamed but never committed')
    clock += 10_000
    await store.recover()
    expect(await sessionState(upload.uploadId)).toBe('failed')
    expect(existsSync(source)).toBe(false)
  })

  test.skipIf(process.getuid?.() === 0)(
    'a passing read fault leaves the job validating and is logged without paths; the sweep queues it later',
    async () => {
      const logged: string[] = []
      const store = await openStore({ log: (message) => logged.push(message) })
      const model = bytesOf(4 * KiB)
      const created = await createJob(store, [file('model.blend', model)])
      const upload = created.uploads[0] as IssuedUpload
      expectOk(await put(store, upload, model))
      const { manifest_sha256 } = await jobRow(created.job.id)
      const source = sourcePath(importsRoot(databasePath()), created.job.id, upload.fileId)
      chmodSync(source, 0o000)
      ;(await inspect())
        .query(
          `UPDATE import_jobs SET state = 'validating', manifest_sha256 = NULL, expires_at = ?
           WHERE id = ?`,
        )
        .run(Date.now() + 60_000, created.job.id)
      await store.recover()
      expect(await jobRow(created.job.id)).toMatchObject({ state: 'validating', error_code: null })
      expect(logged).toEqual([`validation of job ${created.job.id} will be retried: EACCES`])
      chmodSync(source, 0o444)
      await store.recover()
      expect(await jobRow(created.job.id)).toMatchObject({ state: 'queued', manifest_sha256 })
      for (const line of logged) expect(line).not.toContain(dir)
    },
  )

  test('a validation past its expiry is left for the reconciler', async () => {
    const store = await openStore()
    const model = bytesOf(1000)
    const created = await createJob(store, [file('model.blend', model)])
    expectOk(await put(store, created.uploads[0] as IssuedUpload, model))
    ;(await inspect())
      .query(
        `UPDATE import_jobs SET state = 'validating', manifest_sha256 = NULL, expires_at = ?
         WHERE id = ?`,
      )
      .run(Date.now() - 1, created.job.id)
    await store.recover()
    expect((await jobRow(created.job.id)).state).toBe('validating')
  })

  test('entering validating sets when the validation counts as abandoned; queued clears it', async () => {
    const store = await openStore()
    const model = bytesOf(1000)
    const created = await createJob(store, [file('model.blend', model)])
    const db = await inspect()
    // A trigger records the row as each move leaves it.
    db.exec(`CREATE TABLE seen (state TEXT, expires_at INTEGER)`)
    db.exec(`CREATE TRIGGER watch AFTER UPDATE OF state ON import_jobs
             BEGIN INSERT INTO seen VALUES (NEW.state, NEW.expires_at); END`)
    const before = Date.now()
    expectOk(await put(store, created.uploads[0] as IssuedUpload, model))
    const seen = db.query(`SELECT state, expires_at FROM seen`).all() as {
      state: string
      expires_at: number | null
    }[]
    expect(seen.map((row) => row.state)).toEqual(['validating', 'queued'])
    expect(seen[0]?.expires_at).toBeGreaterThanOrEqual(before + 10 * 60_000)
    expect(seen[1]?.expires_at).toBeNull()
  })
})

describe('caps', () => {
  test('bodies in flight are capped: the next waits its turn without being read', async () => {
    const store = await openStore({ maxActiveUploads: 1 })
    const a = bytesOf(32 * KiB)
    const b = bytesOf(32 * KiB, 2)
    const created = await createJob(store, [file('a.bin', a), file('b.bin', b, 'dependency')])
    const [ua, ub] = created.uploads as [IssuedUpload, IssuedUpload]
    let open!: () => void
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    const first = store.receiveUpload(ua.uploadId, ua.token, feed(a, { gate }).stream)
    await sleep(20)
    const waiting = feed(b)
    expect(await store.receiveUpload(ub.uploadId, ub.token, waiting.stream)).toMatchObject({
      ok: false,
      code: 'too_many_uploads',
    })
    expect(waiting.pulls).toBe(0)
    expect(await sessionState(ub.uploadId)).toBe('open')
    open()
    expectOk(await first)
    expect(expectOk(await put(store, ub, b)).job.state).toBe('queued')
  })

  test('jobs taking files are capped; abandoned and finished ones do not count', async () => {
    let clock = Date.now()
    const store = await openStore({ maxUploadingJobs: 2, now: () => clock })
    const model = bytesOf(100)
    const declare = () =>
      store.createImportJob({
        principal: 'admin',
        profile: 'balanced',
        files: [file('model.blend', model)],
      })
    const first = expectOk(await declare()) as CreatedImportJob
    expectOk(await declare())
    expect(await declare()).toMatchObject({ ok: false, code: 'too_many_jobs' })
    expectOk(await store.cancelImportJob(first.job.id))
    const third = expectOk(await declare()) as CreatedImportJob
    expectOk(await put(store, third.uploads[0] as IssuedUpload, model))
    expectOk(await declare())
    expect(await declare()).toMatchObject({ ok: false, code: 'too_many_jobs' })
    clock += IMPORT_LIMITS.uploadTokenTtlMs + 1
    expectOk(await declare())
    expect((await inspect()).query(`SELECT count(*) AS n FROM import_jobs`).get()).toEqual({
      n: 5,
    })
  })
})

describe('listing', () => {
  test('a principal sees only its own jobs, newest first, in every state', async () => {
    let clock = 1_000_000
    const store = await openStore({ now: () => clock })
    const declare = async (principal: 'admin' | 'scene-token', name: string) => {
      clock += 1000
      const model = bytesOf(100)
      return expectOk(
        await store.createImportJob({
          principal,
          profile: 'balanced',
          files: [file(name, model), file('tex.png', bytesOf(20, 3), 'dependency')],
        }),
      ) as CreatedImportJob
    }
    const first = await declare('admin', 'first.step')
    const agent = await declare('scene-token', 'agent.dwg')
    const second = await declare('admin', 'second.ifc')
    expectOk(await store.cancelImportJob(first.job.id))

    const admin = store.listImportJobs('admin')
    expect(admin.map((job) => job.id)).toEqual([second.job.id, first.job.id])
    expect(admin[0]).toEqual({
      id: second.job.id,
      state: 'uploading',
      profile: 'balanced',
      error: null,
      createdAt: 1_003_000,
      updatedAt: 1_003_000,
      expiresAt: 1_003_000 + IMPORT_LIMITS.uploadTokenTtlMs,
      primaryPath: 'second.ifc',
      fileCount: 2,
      bytes: 120,
    })
    expect(admin[1]?.state).toBe('cancelled')
    expect(store.listImportJobs('scene-token').map((job) => job.id)).toEqual([agent.job.id])

    const listed = JSON.stringify(store.listImportJobs('admin'))
    for (const upload of [...first.uploads, ...second.uploads])
      expect(listed).not.toContain(upload.token)
    expect(listed).not.toContain(dir)
  })

  test('the limit is clamped and jobs declared in the same millisecond keep their order', async () => {
    const store = await openStore({ now: () => 5_000 })
    const ids: string[] = []
    for (let i = 0; i < 3; i++)
      ids.push((await createJob(store, [file(`m${i}.obj`, bytesOf(10))])).job.id)
    expect(store.listImportJobs('admin', 2).map((job) => job.id)).toEqual([ids[2], ids[1]])
    expect(store.listImportJobs('admin', 0)).toHaveLength(1)
    expect(store.listImportJobs('admin', 10_000)).toHaveLength(3)
  })
})

describe('secrecy', () => {
  test('tokens never reach the database files, the job view or the console', async () => {
    const logged: string[] = []
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((a) => String(a)).join(' '))
      }),
    )
    try {
      const store = await openStore({ log: (message) => logged.push(message) })
      const model = bytesOf(8 * KiB)
      const tex = bytesOf(4 * KiB, 2)
      const created = await createJob(store, [
        file('model.blend', model),
        file('tex.png', tex, 'dependency'),
      ])
      const [m, t] = created.uploads as [IssuedUpload, IssuedUpload]
      expectOk(await put(store, m, model))
      await store.receiveUpload(t.uploadId, 'z'.repeat(43), feed(tex).stream)
      await store.receiveUpload(
        t.uploadId,
        t.token,
        feed(tex, { chunk: KiB, errorAfter: 2 * KiB }).stream,
      )
      const fresh = (await store.reissueUpload(created.job.id, t.fileId)) as IssuedUpload
      expectOk(await put(store, fresh, tex))
      const tokens = [m.token, t.token, fresh.token]

      const view = JSON.stringify(store.getImportJob(created.job.id))
      for (const token of tokens) expect(view).not.toContain(token)
      expect(view).not.toContain(importsRoot(databasePath()))
      expect(view).not.toContain(dir)

      const databaseFiles = readdirSync(dir).filter(
        (name) => name.startsWith('pascal.db') && statSync(join(dir, name)).isFile(),
      )
      expect(databaseFiles).toContain('pascal.db')
      for (const name of databaseFiles) {
        const raw = readFileSync(join(dir, name)).toString('latin1')
        for (const token of tokens) expect(raw).not.toContain(token)
      }
      for (const line of logged) for (const token of tokens) expect(line).not.toContain(token)
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })
})
