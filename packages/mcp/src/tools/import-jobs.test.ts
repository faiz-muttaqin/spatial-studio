import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import { createSessionBridge } from '../bridge/session-scene'
import { IMPORT_LIMITS, importsRoot, sourcePath, transitionJob } from '../imports/contract'
import {
  ACADRUST_EXTRACT_INSTALL,
  FLAT_DRAWING_NEXT,
  NO_3D_FACES_DETAIL,
} from '../imports/flat-drawing'
import { ImportQueue } from '../imports/queue'
import { GIT_SHA, insertQueuedJob } from '../imports/queue/test-support/fixtures'
import { cannedRunner, MODEL_BYTES } from '../imports/queue/test-support/runners'
import { ImportUploadStore, type ImportUploadStoreOptions } from '../imports/upload'
import { ImportWorker } from '../imports/worker'
import { createPascalMcpServer } from '../server'
import { openSqliteDatabase, type SqliteDatabase } from '../storage/sqlite-driver'
import { WorkspaceItems } from '../storage/workspace-items'
import { connectHttp, type HttpTransportHandle } from '../transports/http'
import type { ImportToolsHost } from './import-jobs'
import { type ImportReviewHost, mcpImportPrincipal } from './import-store'

const MiB = 1024 * 1024
const PLENTY = async () => 1024 * 1024 * MiB
const PUBLIC = { PASCAL_PUBLIC_URL: 'https://studio.example.com/' }

let dir = ''
const cleanups: (() => unknown)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = ''
  reviewing = null
})

const databasePath = () => join(dir, 'pascal.db')

/** A store on the shared database: one plays this MCP server, another the editor's routes. */
async function openStore(options: ImportUploadStoreOptions = {}) {
  if (!dir) dir = mkdtempSync(join(tmpdir(), 'import-tools-'))
  const store = await ImportUploadStore.open({
    databasePath: databasePath(),
    freeBytes: PLENTY,
    sweepIntervalMs: 0,
    log: () => {},
    ...options,
  })
  cleanups.push(() => store.close())
  return store
}

async function inspect(): Promise<SqliteDatabase> {
  const db = await openSqliteDatabase(databasePath())
  cleanups.push(() => db.close())
  return db
}

/** The queue's database and the library, on the same database, as the MCP binary opens them. */
let reviewing: Promise<ImportReviewHost> | null = null
function review(): Promise<ImportReviewHost> {
  reviewing ??= ImportQueue.open({ databasePath: databasePath(), freeBytes: () => 1024 ** 4 }).then(
    (queue) => {
      cleanups.push(() => queue.close())
      return { queue, library: new WorkspaceItems(databasePath()) }
    },
  )
  return reviewing
}

function serverFor(host: Partial<ImportToolsHost> & Pick<ImportToolsHost, 'store'>) {
  return createPascalMcpServer({
    bridge: createSessionBridge(),
    imports: { principal: 'scene-token', env: PUBLIC, review, ...host },
  })
}

async function connect(host: Partial<ImportToolsHost> & Pick<ImportToolsHost, 'store'>) {
  const server = serverFor(host)
  const client = new Client({ name: 'import-tools-test', version: '0.0.0' })
  const [left, right] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(left), client.connect(right)])
  cleanups.push(async () => {
    await client.close()
    await server.close()
  })
  return client
}

type Answer = { isError: boolean; text: string; value: Record<string, any> }

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<Answer> {
  const result = await client.callTool({ name, arguments: args })
  const text = (result.content as { type: string; text: string }[])[0]?.text ?? ''
  return { isError: result.isError === true, text, value: JSON.parse(text) }
}

function bytesOf(n: number, seed = 1) {
  const bytes = new Uint8Array(n)
  for (let i = 0; i < n; i++) bytes[i] = (i * 31 + seed) & 255
  return bytes
}

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** What the editor's PUT route does with a request: the real store receives the body. */
function put(
  editor: ImportUploadStore,
  upload: { uploadId: string; token: string },
  body: Uint8Array,
) {
  return editor.receiveUpload(upload.uploadId, upload.token, new Blob([body]).stream(), {
    contentLength: body.byteLength,
  })
}

const MODEL = bytesOf(3000, 1)
const TEXTURE = bytesOf(1200, 7)
const DECLARED = [
  { path: 'house/model.obj', role: 'primary', bytes: MODEL.byteLength, sha256: sha(MODEL) },
  { path: 'house/wood.png', role: 'dependency', bytes: TEXTURE.byteLength },
]

describe('create_import_job', () => {
  test("issues one capability per file, with the editor's PUT URL and a curl that sends it", async () => {
    const store = await openStore()
    const client = await connect({ store: async () => store })
    const before = Date.now()
    const created = await call(client, 'create_import_job', { files: DECLARED })
    expect(created.isError).toBe(false)
    const { job, uploads } = created.value
    expect(job).toMatchObject({ state: 'uploading', profile: 'balanced' })
    expect(job.id).toMatch(/^[0-9a-z]{16,32}$/)
    expect(uploads.map((u: any) => [u.path, u.role, u.bytes])).toEqual([
      ['house/model.obj', 'primary', MODEL.byteLength],
      ['house/wood.png', 'dependency', TEXTURE.byteLength],
    ])
    for (const upload of uploads) {
      expect(upload.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(upload.url).toBe(`https://studio.example.com/api/imports/uploads/${upload.uploadId}`)
      expect(upload.curl).toBe(
        `curl -sS -g --fail-with-body -L --max-redirs 0 --upload-file './${upload.path}' -H 'Authorization: Bearer ${upload.token}' '${upload.url}'`,
      )
      const expires = Date.parse(upload.expiresAt)
      expect(expires).toBeGreaterThanOrEqual(before + IMPORT_LIMITS.uploadTokenTtlMs)
      expect(expires).toBeLessThanOrEqual(Date.now() + IMPORT_LIMITS.uploadTokenTtlMs)
    }
    expect(new Set(uploads.map((u: any) => u.token)).size).toBe(2)
    expect(created.value.note).toBeUndefined()
    expect(created.value.next).toContain('reissue_import_upload')
    // Recorded as the MCP caller's principal; only the token's hash is stored.
    const db = await inspect()
    expect(db.query(`SELECT principal, profile FROM import_jobs`).all()).toEqual([
      { principal: 'scene-token', profile: 'balanced' },
    ])
    const stored = JSON.stringify(db.query(`SELECT * FROM import_upload_sessions`).all())
    for (const upload of uploads) expect(stored).not.toContain(upload.token)
  })

  test('a capability it issues uploads through the editor and the job reaches queued', async () => {
    const mcp = await openStore()
    const editor = await openStore()
    const client = await connect({ store: async () => mcp })
    const { job, uploads } = (
      await call(client, 'create_import_job', { files: DECLARED, profile: 'preserve-detail' })
    ).value
    const first = await put(editor, uploads[0], MODEL)
    expect(first).toMatchObject({ ok: true, job: { id: job.id, state: 'uploading' } })
    const last = await put(editor, uploads[1], TEXTURE)
    expect(last).toMatchObject({ ok: true, job: { id: job.id, state: 'queued' } })

    const read = await call(client, 'get_import_job', { jobId: job.id })
    expect(read.isError).toBe(false)
    expect(read.value.job).toMatchObject({
      id: job.id,
      state: 'queued',
      profile: 'preserve-detail',
      error: null,
      expiresAt: null,
    })
    expect(read.value.job.manifestSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(read.value.job.files).toEqual([
      expect.objectContaining({ path: 'house/model.obj', state: 'present', sha256: sha(MODEL) }),
      expect.objectContaining({ path: 'house/wood.png', state: 'present', sha256: sha(TEXTURE) }),
    ])
    expect(read.value.next).toContain('isolation_unavailable')
  })

  test('without the editor address the url is a path and the note says to prefix it', async () => {
    const store = await openStore()
    const client = await connect({ store: async () => store, env: {} })
    const created = await call(client, 'create_import_job', { files: [DECLARED[0]] })
    const [upload] = created.value.uploads
    expect(upload.url).toBe(`/api/imports/uploads/${upload.uploadId}`)
    expect(
      upload.curl.endsWith(`"\${EDITOR_URL%/}"'/api/imports/uploads/${upload.uploadId}'`),
    ).toBe(true)
    expect(created.value.note).toContain('EDITOR_URL')
  })

  test('refuses what the store refuses, with the same code, and stores nothing', async () => {
    const store = await openStore()
    const client = await connect({ store: async () => store })
    const file = (path: string, role: string, bytes = 10) => ({ path, role, bytes })
    const cases: [string, Record<string, unknown>[]][] = [
      ['invalid_path', [file('../escape.obj', 'primary')]],
      ['invalid_path', [file('/abs/model.obj', 'primary')]],
      ['invalid_path', [file('house\\model.obj', 'primary')]],
      ['file_too_large', [file('model.obj', 'primary', IMPORT_LIMITS.maxFileBytes + 1)]],
      ['primary_count', [file('a.obj', 'primary'), file('b.obj', 'primary')]],
      ['primary_count', [file('a.png', 'dependency')]],
      ['path_collision', [file('Model.obj', 'primary'), file('model.OBJ', 'dependency')]],
      [
        'job_too_large',
        [file('a.obj', 'primary', 10 * MiB), file('b.bin', 'dependency', 10 * MiB)],
      ],
    ]
    for (const [code, files] of cases) {
      const direct = await store.createImportJob({
        principal: 'scene-token',
        profile: 'balanced',
        files: files as never,
      })
      const answer = await call(client, 'create_import_job', { files })
      expect({ files, isError: answer.isError, code: answer.value.code }).toEqual({
        files,
        isError: true,
        code,
      })
      expect(direct).toMatchObject({ ok: false, code })
    }
    const db = await inspect()
    expect(db.query(`SELECT count(*) AS n FROM import_jobs`).get()).toEqual({ n: 0 })
  })

  test('refuses a malformed declaration before the store sees it', async () => {
    const store = await openStore()
    const client = await connect({ store: async () => store })
    const primary = DECLARED[0] as Record<string, unknown>
    for (const args of [
      { files: [] },
      { files: [primary], profile: 'custom' },
      { files: [primary], profile: { id: 'custom' } },
      { files: [{ ...primary, sha256: 'A'.repeat(64) }] },
      { files: [{ ...primary, bytes: -1 }] },
      { files: [{ ...primary, bytes: 1.5 }] },
      { files: [{ ...primary, role: 'source' }] },
      { files: [{ ...primary, local: '/Users/me/model.obj' }] },
      { files: [primary], principal: 'admin' },
      {
        files: Array.from({ length: IMPORT_LIMITS.maxFilesPerJob + 1 }, (_, i) => ({
          path: `f${i}.bin`,
          role: i === 0 ? 'primary' : 'dependency',
          bytes: 1,
        })),
      },
    ]) {
      const answer = await call(client, 'create_import_job', args)
      expect({ args, isError: answer.isError, code: answer.value.code }).toEqual({
        args,
        isError: true,
        code: 'invalid_input',
      })
    }
  })

  test('says when too many jobs take files, and when the store cannot open', async () => {
    const store = await openStore({ maxUploadingJobs: 1 })
    const client = await connect({ store: async () => store })
    expect((await call(client, 'create_import_job', { files: [DECLARED[0]] })).isError).toBe(false)
    const busy = await call(client, 'create_import_job', { files: [DECLARED[0]] })
    expect(busy.value).toMatchObject({ code: 'too_many_jobs', retryAfterSeconds: 60 })

    const broken = await connect({
      store: async () => {
        throw new Error('SQLITE_CANTOPEN: /secret/place/pascal.db')
      },
    })
    for (const [name, args] of [
      ['create_import_job', { files: [DECLARED[0]] }],
      ['get_import_job', { jobId: 'abcdefghijklmnop' }],
      ['cancel_import_job', { jobId: 'abcdefghijklmnop' }],
      ['reissue_import_upload', { jobId: 'abcdefghijklmnop', fileId: 'abcdefghijklmnop' }],
    ] as const) {
      const answer = await call(broken, name, args)
      expect(answer).toMatchObject({ isError: true, value: { code: 'imports_unavailable' } })
      expect(answer.text).not.toContain('/secret/place')
    }
  })

  test('answers a failure inside the store by its code, never its message', async () => {
    const leak = Object.assign(new Error("EACCES: permission denied, rm '/secret/place/x'"), {
      code: 'EACCES',
    })
    const thrower = () => {
      throw leak
    }
    const store = {
      createImportJob: thrower,
      getImportJob: thrower,
      cancelImportJob: thrower,
      reissueUpload: thrower,
    } as unknown as ImportUploadStore
    const client = await connect({ store: async () => store })
    for (const [name, args] of [
      ['create_import_job', { files: [DECLARED[0]] }],
      ['get_import_job', { jobId: 'abcdefghijklmnop' }],
      ['cancel_import_job', { jobId: 'abcdefghijklmnop' }],
      ['reissue_import_upload', { jobId: 'abcdefghijklmnop', fileId: 'abcdefghijklmnop' }],
    ] as const) {
      const answer = await call(client, name, args)
      expect(answer).toMatchObject({
        isError: true,
        value: { code: 'import_failed', reason: 'EACCES' },
      })
      expect(answer.text).not.toContain('/secret/place')
    }
  })

  // A stand-in for the editor's PUT route, so the returned command runs as it would for an agent.
  test.skipIf(!Bun.which('curl'))(
    'the curl it returns sends each file, odd names included, and the job is queued',
    async () => {
      const mcp = await openStore()
      const editor = await openStore()
      const route = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        async fetch(request) {
          const uploadId = new URL(request.url).pathname.split('/').at(-1) ?? ''
          const token = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? ''
          const length = request.headers.get('content-length')
          const received = await editor.receiveUpload(uploadId, token, request.body, {
            contentLength: length === null ? undefined : Number(length),
          })
          return Response.json(received, { status: received.ok ? 201 : 400 })
        },
      })
      cleanups.push(() => route.stop(true))
      const client = await connect({
        store: async () => mcp,
        env: { PASCAL_PUBLIC_URL: `http://127.0.0.1:${route.port}` },
      })
      const folder = join(dir, 'agent')
      mkdirSync(join(folder, 'house'), { recursive: true })
      const files = [
        { path: 'house/model[1].obj', role: 'primary', bytes: MODEL.byteLength, body: MODEL },
        {
          path: "house/wood {v2} it's.png",
          role: 'dependency',
          bytes: TEXTURE.byteLength,
          body: TEXTURE,
        },
      ]
      for (const file of files) writeFileSync(join(folder, file.path), file.body)
      const { job, uploads } = (
        await call(client, 'create_import_job', {
          files: files.map(({ body: _, ...declared }) => declared),
        })
      ).value
      // A redirect (a proxy sending http to https, say) fails the command instead of reporting
      // success for an upload that never happened; the capability is still unused.
      const mover = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: (request) =>
          Response.redirect(request.url.replace(`:${mover.port}`, `:${route.port}`), 301),
      })
      cleanups.push(() => mover.stop(true))
      const redirected = Bun.spawn(
        ['/bin/sh', '-c', uploads[0].curl.replace(`:${route.port}/`, `:${mover.port}/`)],
        { cwd: folder, stdout: 'pipe', stderr: 'pipe' },
      )
      expect(await redirected.exited).not.toBe(0)
      expect(mcp.getImportJob(job.id)?.files[0]?.upload?.state).toBe('open')
      for (const upload of uploads) {
        const run = Bun.spawn(['/bin/sh', '-c', upload.curl], { cwd: folder, stdout: 'pipe' })
        expect(await run.exited).toBe(0)
        expect(JSON.parse(await new Response(run.stdout).text())).toMatchObject({ ok: true })
      }
      const read = await call(client, 'get_import_job', { jobId: job.id })
      expect(read.value.job.state).toBe('queued')
      // A refusal (here a wrong capability) fails the command and still prints why.
      const wrong = uploads[0].curl.replace(uploads[0].token, 'x'.repeat(43))
      const refused = Bun.spawn(['/bin/sh', '-c', wrong], { cwd: folder, stdout: 'pipe' })
      expect(await refused.exited).not.toBe(0)
      expect(JSON.parse(await new Response(refused.stdout).text())).toMatchObject({
        ok: false,
        code: 'invalid_token',
      })
    },
  )
})

describe('get_import_job', () => {
  test('never returns a capability or a disk path, at any stage', async () => {
    const mcp = await openStore()
    const editor = await openStore()
    const client = await connect({ store: async () => mcp })
    const tokens: string[] = []
    const readAll: string[] = []
    const read = async (jobId: string) => {
      const answer = await call(client, 'get_import_job', { jobId })
      expect(answer.isError).toBe(false)
      readAll.push(answer.text)
      return answer.value
    }

    const queued = (await call(client, 'create_import_job', { files: DECLARED })).value
    tokens.push(...queued.uploads.map((u: any) => u.token))
    expect((await read(queued.job.id)).job.state).toBe('uploading')
    await put(editor, queued.uploads[0], MODEL)
    const midway = await read(queued.job.id)
    expect(Object.keys(midway.job).toSorted()).toEqual(
      [
        'createdAt',
        'error',
        'expiresAt',
        'files',
        'id',
        'manifestSha256',
        'profile',
        'review',
        'state',
        'updatedAt',
      ].toSorted(),
    )
    expect(midway.job.files.map((f: any) => [f.path, f.state, f.upload.state])).toEqual([
      ['house/model.obj', 'present', 'complete'],
      ['house/wood.png', 'staging', 'open'],
    ])
    for (const file of midway.job.files)
      expect(Object.keys(file).toSorted()).toEqual(
        ['bytes', 'id', 'path', 'role', 'sha256', 'state', 'upload'].toSorted(),
      )
    await put(editor, queued.uploads[1], TEXTURE)
    expect((await read(queued.job.id)).job.state).toBe('queued')

    const cancelled = (await call(client, 'create_import_job', { files: DECLARED })).value
    tokens.push(...cancelled.uploads.map((u: any) => u.token))
    await put(editor, cancelled.uploads[0], MODEL)
    await call(client, 'cancel_import_job', { jobId: cancelled.job.id })
    expect((await read(cancelled.job.id)).job.state).toBe('cancelled')

    const everything = readAll.join('\n')
    for (const token of tokens) expect(everything).not.toContain(token)
    for (const fragment of [dir, '.imports', 'staging/', 'source/', '.part'])
      expect(everything).not.toContain(fragment)
  })

  test("masks disk paths in a job's error detail and bounds its length", async () => {
    const store = await openStore()
    const client = await connect({ store: async () => store })
    const { job } = (await call(client, 'create_import_job', { files: [DECLARED[0]] })).value
    const detail = `worker could not read /data/pascal.db.imports/${job.id}/source/x or C:\\Users\\me\\x.obj (house/model.obj) ${'z'.repeat(1000)}`
    transitionJob(await inspect(), job.id, 'uploading', 'failed', Date.now(), {
      errorCode: 'internal_error',
      errorDetail: detail,
    })
    const read = await call(client, 'get_import_job', { jobId: job.id })
    const shown = read.value.job.error
    expect(shown.code).toBe('internal_error')
    expect(
      shown.detail.startsWith('worker could not read <path> or <path> (house/model.obj) z'),
    ).toBe(true)
    expect(shown.detail.length).toBeLessThanOrEqual(300)
    expect(read.text).not.toContain('/data/')
    expect(read.text).not.toContain('Users')
  })

  test('a drawing that failed for want of 3D faces is told how to model it from its plan', async () => {
    const store = await openStore()
    const client = await connect({ store: async () => store })
    const fail = async (path: string, detail: string) => {
      const { job } = (
        await call(client, 'create_import_job', { files: [{ path, role: 'primary', bytes: 10 }] })
      ).value
      transitionJob(await inspect(), job.id, 'uploading', 'failed', Date.now(), {
        errorCode: 'converter_output_invalid',
        errorDetail: detail,
      })
      return (await call(client, 'get_import_job', { jobId: job.id })).value
    }
    const sentence = `${NO_3D_FACES_DETAIL} (solids, regions, bodies, surfaces, meshes and 3D faces in model space)`
    const flat = await fail('plans/ground floor.dwg', sentence)
    expect(flat.job.error).toEqual({ code: 'converter_output_invalid', detail: sentence })
    expect(flat.next).toBe(FLAT_DRAWING_NEXT)
    expect(flat.next).toContain(ACADRUST_EXTRACT_INSTALL)
    for (const name of ['create_story_shell', 'add_wall', 'add_door', 'add_window', 'apply_patch'])
      expect(flat.next).toContain(`\`${name}\``)

    const other = await fail('plans/ground floor.dwg', 'result.json lists an output path twice')
    expect(other.next).toBe('`error.code` says why. To import the files again, declare a new job.')
    expect((await fail('house.blend', sentence)).next).not.toBe(FLAT_DRAWING_NEXT)

    const { tools } = await client.listTools()
    const described = (name: string) => tools.find((tool) => tool.name === name)?.description ?? ''
    expect(described('create_import_job')).toContain(ACADRUST_EXTRACT_INSTALL)
    expect(described('get_import_job')).toContain('acadrust-extract')
  })

  test('reads a job the editor declared, and answers not_found for any other id', async () => {
    const mcp = await openStore()
    const editor = await openStore()
    const client = await connect({ store: async () => mcp })
    const declared = await editor.createImportJob({
      principal: 'admin',
      profile: 'lightweight-mobile',
      files: [DECLARED[0] as never],
    })
    if (!declared.ok) throw new Error(declared.code)
    const read = await call(client, 'get_import_job', { jobId: declared.job.id })
    expect(read.value.job).toMatchObject({ id: declared.job.id, profile: 'lightweight-mobile' })

    for (const jobId of ['abcdefghijklmnop', '../../pascal.db', ''])
      expect((await call(client, 'get_import_job', { jobId })).value).toMatchObject({
        code: 'not_found',
      })
  })
})

describe('cancel_import_job', () => {
  test('ends an uploading job, deletes what it received, and its capabilities stop working', async () => {
    const mcp = await openStore()
    const editor = await openStore()
    const client = await connect({ store: async () => mcp })
    const { job, uploads } = (await call(client, 'create_import_job', { files: DECLARED })).value
    await put(editor, uploads[0], MODEL)
    const jobFolder = join(importsRoot(databasePath()), job.id)
    expect(existsSync(jobFolder)).toBe(true)

    const cancelled = await call(client, 'cancel_import_job', { jobId: job.id })
    expect(cancelled).toMatchObject({
      isError: false,
      value: { job: { id: job.id, state: 'cancelled' } },
    })
    expect(existsSync(jobFolder)).toBe(false)
    expect(await put(editor, uploads[1], TEXTURE)).toMatchObject({
      ok: false,
      code: 'upload_closed',
    })
    expect(editor.getImportJob(job.id)?.files.map((f) => f.state)).toEqual(['deleted', 'deleted'])
    // Again: nothing more to do.
    expect((await call(client, 'cancel_import_job', { jobId: job.id })).value).toEqual({
      job: { id: job.id, state: 'cancelled' },
    })
  })

  test.skipIf(process.getuid?.() === 0)(
    'reports a committed cancel when its files cannot all be removed yet, without a path',
    async () => {
      const mcp = await openStore()
      const editor = await openStore()
      const client = await connect({ store: async () => mcp })
      const { job, uploads } = (await call(client, 'create_import_job', { files: DECLARED })).value
      await put(editor, uploads[0], MODEL)
      const source = join(importsRoot(databasePath()), job.id, 'source')
      chmodSync(source, 0o555)
      cleanups.push(() => existsSync(source) && chmodSync(source, 0o755))
      const cancelled = await call(client, 'cancel_import_job', { jobId: job.id })
      expect(cancelled).toMatchObject({
        isError: false,
        value: { job: { id: job.id, state: 'cancelled' } },
      })
      expect(cancelled.value.note).toContain('could not be removed')
      expect(cancelled.text).not.toContain(dir)
      chmodSync(source, 0o755)
      expect((await call(client, 'cancel_import_job', { jobId: job.id })).value).toEqual({
        job: { id: job.id, state: 'cancelled' },
      })
      expect(existsSync(join(importsRoot(databasePath()), job.id))).toBe(false)
    },
  )

  test('stops a body the editor is receiving in its own process', async () => {
    let clock = Date.now()
    const mcp = await openStore()
    const editor = await openStore({ now: () => clock })
    const client = await connect({ store: async () => mcp })
    const { job, uploads } = (await call(client, 'create_import_job', { files: [DECLARED[0]] }))
      .value
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let waiting = false
    let sent = 0
    const half = MODEL.byteLength / 2
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (sent === 0) {
            controller.enqueue(MODEL.slice(0, half))
            sent = half
            return
          }
          if (sent === half) {
            waiting = true
            await gate
            controller.enqueue(MODEL.slice(half))
            sent = MODEL.byteLength
            return
          }
          controller.close()
        },
      },
      { highWaterMark: 0 },
    )
    const receiving = editor.receiveUpload(uploads[0].uploadId, uploads[0].token, body, {
      contentLength: MODEL.byteLength,
    })
    for (let i = 0; i < 200 && !waiting; i++) await new Promise((r) => setTimeout(r, 5))
    expect(waiting).toBe(true)

    const cancelled = await call(client, 'cancel_import_job', { jobId: job.id })
    expect(cancelled.value).toEqual({ job: { id: job.id, state: 'cancelled' } })
    // The editor's receiver records its progress at most once a second and then finds the
    // session cancelled by the other process.
    clock += 2_000
    release()
    expect(await receiving).toMatchObject({ ok: false, code: 'upload_closed' })
    expect(existsSync(join(importsRoot(databasePath()), job.id))).toBe(false)
    expect(mcp.getImportJob(job.id)?.files[0]).toMatchObject({
      state: 'deleted',
      upload: { state: 'cancelled' },
    })
  })

  test('cancels a job whose files all arrived while it is still validating', async () => {
    const store = await openStore()
    const client = await connect({ store: async () => store })
    const { job, uploads } = (await call(client, 'create_import_job', { files: [DECLARED[0]] }))
      .value
    // What a receiver commits with the last file (bytes in source/, the row present, the job
    // validating), with the validation itself not yet done, as after a crash.
    const db = await inspect()
    const source = sourcePath(importsRoot(databasePath()), job.id, uploads[0].fileId)
    mkdirSync(join(source, '..'), { recursive: true })
    writeFileSync(source, MODEL, { mode: 0o444 })
    const now = Date.now()
    db.query(
      `UPDATE import_files SET state = 'present', sha256 = ?, updated_at = ? WHERE id = ?`,
    ).run(sha(MODEL), now, uploads[0].fileId)
    db.query(
      `UPDATE import_upload_sessions SET state = 'complete', updated_at = ? WHERE id = ?`,
    ).run(now, uploads[0].uploadId)
    expect(
      transitionJob(db, job.id, 'uploading', 'validating', now, { expiresAt: now + 600_000 }),
    ).toBe(true)
    expect((await call(client, 'get_import_job', { jobId: job.id })).value.job.state).toBe(
      'validating',
    )

    expect((await call(client, 'cancel_import_job', { jobId: job.id })).value).toEqual({
      job: { id: job.id, state: 'cancelled' },
    })
    expect(existsSync(join(importsRoot(databasePath()), job.id))).toBe(false)
    expect(store.getImportJob(job.id)?.files[0]?.state).toBe('deleted')
  })

  test('refuses a queued job with its state, and an unknown one', async () => {
    const mcp = await openStore()
    const editor = await openStore()
    const client = await connect({ store: async () => mcp })
    const { job, uploads } = (await call(client, 'create_import_job', { files: [DECLARED[0]] }))
      .value
    await put(editor, uploads[0], MODEL)
    const refused = await call(client, 'cancel_import_job', { jobId: job.id })
    expect(refused).toMatchObject({
      isError: true,
      value: { code: 'not_cancellable', state: 'queued' },
    })
    expect(mcp.getImportJob(job.id)?.state).toBe('queued')
    expect(
      (await call(client, 'cancel_import_job', { jobId: 'abcdefghijklmnop' })).value,
    ).toMatchObject({ code: 'not_found' })
  })
})

describe('reissue_import_upload', () => {
  test('replaces the capability of a file whose body failed; the old one stops working', async () => {
    const mcp = await openStore()
    const editor = await openStore()
    const client = await connect({ store: async () => mcp })
    const { job, uploads } = (await call(client, 'create_import_job', { files: [DECLARED[0]] }))
      .value
    const [first] = uploads
    // A body cut short: the session fails and its capability is spent.
    const cut = await editor.receiveUpload(
      first.uploadId,
      first.token,
      new Blob([MODEL.slice(0, 100)]).stream(),
    )
    expect(cut).toMatchObject({ ok: false, code: 'length_mismatch' })
    const failed = await call(client, 'get_import_job', { jobId: job.id })
    expect(failed.value.job.files[0].upload.state).toBe('failed')

    const reissued = await call(client, 'reissue_import_upload', {
      jobId: job.id,
      fileId: first.fileId,
    })
    expect(reissued.isError).toBe(false)
    const { upload } = reissued.value
    expect(upload).toMatchObject({ fileId: first.fileId, path: first.path, bytes: first.bytes })
    expect(upload.uploadId).not.toBe(first.uploadId)
    expect(upload.token).not.toBe(first.token)
    expect(upload.url).toBe(`https://studio.example.com/api/imports/uploads/${upload.uploadId}`)
    expect(upload.curl).toContain(upload.token)
    expect(await put(editor, first, MODEL)).toMatchObject({ ok: false, code: 'upload_closed' })
    expect(await put(editor, upload, MODEL)).toMatchObject({ ok: true, job: { state: 'queued' } })
  })

  test('refuses a file that arrived, a job that takes no more files, and unknown ids', async () => {
    const mcp = await openStore()
    const editor = await openStore()
    const client = await connect({ store: async () => mcp })
    const { job, uploads } = (await call(client, 'create_import_job', { files: DECLARED })).value
    await put(editor, uploads[0], MODEL)
    const reissue = (fileId: string, jobId = job.id) =>
      call(client, 'reissue_import_upload', { jobId, fileId })
    expect((await reissue(uploads[0].fileId)).value).toMatchObject({ code: 'file_present' })
    expect((await reissue('abcdefghijklmnop')).value).toMatchObject({ code: 'not_found' })
    expect((await reissue(uploads[1].fileId, 'abcdefghijklmnop')).value).toMatchObject({
      code: 'not_found',
    })
    await put(editor, uploads[1], TEXTURE)
    expect((await reissue(uploads[1].fileId)).value).toMatchObject({
      code: 'job_not_uploading',
      state: 'queued',
    })
    const single = (await call(client, 'create_import_job', { files: [DECLARED[0]] })).value
    await call(client, 'cancel_import_job', { jobId: single.job.id })
    expect((await reissue(single.uploads[0].fileId, single.job.id)).value).toMatchObject({
      code: 'job_not_uploading',
      state: 'cancelled',
    })
  })
})

describe('over the HTTP transport', () => {
  let handle: HttpTransportHandle | null = null
  afterEach(async () => {
    await handle?.close()
    handle = null
  })

  test("takes the editor's address from the MCP request's host only when it names a site", async () => {
    const store = await openStore()
    handle = await connectHttp(() => serverFor({ store: async () => store, env: {} }), 0)
    const endpoint = new URL(`http://127.0.0.1:${handle.port}/mcp`)
    const declare = async (headers: Record<string, string> = {}) => {
      const client = new Client({ name: 'import-tools-http', version: '0.0.0' })
      const transport = new StreamableHTTPClientTransport(endpoint, {
        // As the reverse proxy forwards it: `proxy_set_header Host $host`.
        fetch: (url, init) =>
          fetch(url, {
            ...init,
            headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers },
          }),
      })
      await client.connect(transport)
      try {
        return (await call(client, 'create_import_job', { files: [DECLARED[0]] })).value
      } finally {
        await client.close()
      }
    }

    const proxied = await declare({ host: 'spatial.example.com' })
    const [upload] = proxied.uploads
    expect(upload.url).toBe(`https://spatial.example.com/api/imports/uploads/${upload.uploadId}`)
    expect(proxied.note).toBeUndefined()

    // A forwarded scheme the caller can set never makes a capability's address cleartext.
    const downgraded = await declare({ host: 'spatial.example.com', 'x-forwarded-proto': 'http' })
    expect(downgraded.uploads[0].url.startsWith('https://spatial.example.com/')).toBe(true)

    // A port means this server's own listener reached directly, never the editor.
    for (const host of ['box.tailnet.ts.net:3917', 'host.docker.internal:3000']) {
      const ported = await declare({ host })
      expect(ported.uploads[0].url).toBe(`/api/imports/uploads/${ported.uploads[0].uploadId}`)
      expect(ported.note).toContain('EDITOR_URL')
    }

    const direct = await declare()
    expect(direct.uploads[0].url).toBe(`/api/imports/uploads/${direct.uploads[0].uploadId}`)
    expect(direct.note).toContain('EDITOR_URL')
  })
})

describe('publish_import_job', () => {
  const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

  /** A job the canned runner (a test runner; no converter runs) took to review_ready. */
  async function reviewedJob() {
    await openStore()
    const { queue } = await review()
    const { jobId } = await insertQueuedJob(queue, {
      files: [{ path: 'Desk lamp.blend', content: 'source bytes' }],
    })
    await new ImportWorker({
      queue,
      runner: cannedRunner('succeed'),
      applicationGitSha: GIT_SHA,
    }).runOnce()
    return jobId
  }

  test('get_import_job shows the reviewed model and its missing preview, then the published item', async () => {
    const jobId = await reviewedJob()
    const client = await connect({ store: async () => openStore() })
    const before = await call(client, 'get_import_job', { jobId })
    expect(before.value.job.state).toBe('review_ready')
    expect(before.value.job.review).toEqual({
      publishedItemId: null,
      outputs: [
        {
          path: 'model.glb',
          role: 'master',
          bytes: MODEL_BYTES.byteLength,
          sha256: sha(MODEL_BYTES),
          publishes: true,
          measured: expect.objectContaining({ maxTriangles: 12 }),
          bounds: { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] },
          preview: {
            state: 'missing',
            reason: 'renderer_unavailable',
            detail: expect.stringContaining('no preview renderer'),
          },
        },
      ],
      report: {
        units: { system: 'm', metresPerUnit: 1, evidence: 'file-header', normalizations: [] },
        hierarchy: 'none',
        coverage: [],
        warnings: [],
        truncated: false,
      },
    })
    expect(before.value.next).toContain('publish_import_job')

    const published = await call(client, 'publish_import_job', { jobId })
    expect(published.isError).toBe(false)
    const itemId = published.value.job.itemId
    expect(published.value).toMatchObject({
      job: { id: jobId, state: 'published' },
      already: false,
    })
    const again = await call(client, 'publish_import_job', { jobId })
    expect(again.value).toMatchObject({ job: { itemId }, already: true })

    const after = await call(client, 'get_import_job', { jobId })
    expect(after.value.job).toMatchObject({
      state: 'published',
      review: { publishedItemId: itemId },
    })
    expect(after.text).not.toContain(dir)
    const { library } = await review()
    expect((await library.list()).map((item) => [item.id, item.name, item.src])).toEqual([
      [itemId, 'Desk lamp', `artifact://${sha(MODEL_BYTES)}`],
    ])
  })

  test('refuses with the codes of the editor route: not_found and not_publishable with the state', async () => {
    await openStore()
    const { queue } = await review()
    const { jobId } = await insertQueuedJob(queue)
    const client = await connect({ store: async () => openStore() })
    const missing = await call(client, 'publish_import_job', { jobId: 'z'.repeat(32) })
    expect([missing.isError, missing.value.code]).toEqual([true, 'not_found'])
    const queued = await call(client, 'publish_import_job', { jobId })
    expect([queued.isError, queued.value.code, queued.value.state]).toEqual([
      true,
      'not_publishable',
      'queued',
    ])
    expect((await call(client, 'get_import_job', { jobId })).value.job.review).toBeNull()
  })
})

describe('the principal a job records', () => {
  test('is scene-token for an HTTP caller with the bearer token, admin for the local operator', () => {
    expect(mcpImportPrincipal({ http: true, authToken: 'secret' })).toBe('scene-token')
    expect(mcpImportPrincipal({ http: true, authToken: undefined })).toBe('admin')
    expect(mcpImportPrincipal({ http: true, authToken: '' })).toBe('admin')
    expect(mcpImportPrincipal({ http: false, authToken: 'secret' })).toBe('admin')
    expect(mcpImportPrincipal({ http: false, authToken: undefined })).toBe('admin')
  })
})
