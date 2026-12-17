import { Database } from 'bun:sqlite'
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server'
import { transitionJob } from '../../../../../packages/mcp/src/imports/contract'
import {
  FLAT_DRAWING_NEXT,
  NO_3D_FACES_DETAIL,
} from '../../../../../packages/mcp/src/imports/flat-drawing'
import { ImportQueue } from '../../../../../packages/mcp/src/imports/queue/store'
import {
  GIT_SHA,
  insertQueuedJob,
} from '../../../../../packages/mcp/src/imports/queue/test-support/fixtures'
import { cannedRunner } from '../../../../../packages/mcp/src/imports/queue/test-support/runners'
import {
  ImportUploadStore,
  type ImportUploadStoreOptions,
} from '../../../../../packages/mcp/src/imports/upload/store'
import { ImportWorker } from '../../../../../packages/mcp/src/imports/worker/loop'
import { openSqliteDatabase } from '../../../../../packages/mcp/src/storage/sqlite-driver'
import { WorkspaceItems } from '../../../../../packages/mcp/src/storage/workspace-items'
import { issueSession, SESSION_COOKIE } from '../../../lib/self-host-auth'
import { config, gateRequest } from '../../../proxy'
import { __setImportReviewForTests } from './_lib/review'
import { __setImportUploadStoreForTests } from './_lib/store'
import * as publishRoute from './[jobId]/publish/route'
import * as jobRoute from './[jobId]/route'
import * as reissueRoute from './[jobId]/uploads/route'
import * as createRoute from './route'
import * as uploadRoute from './uploads/[uploadId]/route'

/**
 * The import routes against a real upload store (SQLite in a temp directory) built from source and
 * injected, on a password-protected host with a scene API token, the way the VM runs.
 */

const ORIGIN = 'https://pascal.example'
const SCENE_TOKEN = 'scene-api-token-for-tests'
const KEYS = ['PASCAL_ADMIN_PASSWORD', 'PASCAL_SCENE_API_TOKEN', 'PASCAL_AUTH'] as const
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]))

let dir = ''
const stores: ImportUploadStore[] = []
const queues: ImportQueue[] = []

beforeAll(() => {
  process.env.PASCAL_ADMIN_PASSWORD = 'secret'
  process.env.PASCAL_SCENE_API_TOKEN = SCENE_TOKEN
  delete process.env.PASCAL_AUTH
})

afterAll(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

afterEach(() => {
  __setImportUploadStoreForTests(null)
  __setImportReviewForTests(null)
  for (const store of stores.splice(0)) store.close()
  for (const queue of queues.splice(0)) queue.close()
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = ''
})

async function useStore(options: ImportUploadStoreOptions = {}) {
  if (!dir) dir = mkdtempSync(join(tmpdir(), 'imports-routes-'))
  const store = await ImportUploadStore.open({
    databasePath: join(dir, 'pascal.db'),
    freeBytes: async () => 1024 ** 4,
    ...options,
  })
  stores.push(store)
  __setImportUploadStoreForTests(store)
  // The review view and publication read the same database, with the library beside it.
  const queue = await ImportQueue.open({
    databasePath: join(dir, 'pascal.db'),
    freeBytes: () => 1024 ** 4,
  })
  queues.push(queue)
  __setImportReviewForTests({ queue, library: new WorkspaceItems(join(dir, 'pascal.db')) })
  return store
}

const cookie = () => ({ cookie: `${SESSION_COOKIE}=${issueSession()}` })
const sceneBearer = { authorization: `Bearer ${SCENE_TOKEN}` }
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const bytesOf = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + 3) & 255)

function body(bytes: Uint8Array) {
  const state = { pulls: 0 }
  let sent = false
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        state.pulls++
        if (sent) controller.close()
        else controller.enqueue(bytes)
        sent = true
      },
    },
    { highWaterMark: 0 },
  )
  return Object.assign(state, { stream })
}

const json = (path: string, method: string, value: unknown, headers: Record<string, string>) =>
  new Request(`${ORIGIN}${path}`, {
    method,
    headers: { host: 'pascal.example', 'content-type': 'application/json', ...headers },
    body: JSON.stringify(value),
  })

const plain = (path: string, method: string, headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}${path}`, { method, headers: { host: 'pascal.example', ...headers } })

function putRequest(
  url: string,
  token: string | null,
  stream: ReadableStream<Uint8Array>,
  length?: number,
  scheme = 'Bearer',
) {
  const headers: Record<string, string> = { host: 'pascal.example' }
  if (token !== null) headers.authorization = `${scheme} ${token}`
  if (length !== undefined) headers['content-length'] = String(length)
  return new Request(`${ORIGIN}${url}`, {
    method: 'PUT',
    headers,
    body: stream,
    duplex: 'half',
  } as RequestInit)
}

const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) })

type Created = {
  job: { id: string; state: string }
  uploads: { uploadId: string; fileId: string; token: string; url: string; bytes: number }[]
}

async function declare(files: { path: string; role: string; bytes: number; sha256?: string }[]) {
  const response = await createRoute.POST(
    json('/api/imports', 'POST', { profile: 'balanced', files }, cookie()),
  )
  expect(response.status).toBe(201)
  return (await response.json()) as Created
}

const put = (
  upload: Created['uploads'][number],
  bytes: Uint8Array,
  token = upload.token,
  scheme = 'Bearer',
) =>
  uploadRoute.PUT(
    putRequest(upload.url, token, body(bytes).stream, bytes.byteLength, scheme),
    params({ uploadId: upload.uploadId }),
  )

describe('route config', () => {
  test('every import route runs on Node and is never cached', () => {
    for (const route of [createRoute, jobRoute, publishRoute, reissueRoute, uploadRoute]) {
      expect(route.runtime).toBe('nodejs')
      expect(route.dynamic).toBe('force-dynamic')
    }
  })

  test('the proxy skips the upload path, so its body streams, and gates nothing else here', () => {
    for (const path of ['/api/imports/uploads/abcdefghijklmnop', '/api/imports/uploads/x.y'])
      expect([path, unstable_doesMiddlewareMatch({ config, url: path })]).toEqual([path, false])
    for (const path of [
      '/api/imports',
      '/api/imports/abcdefghijklmnop',
      '/api/imports/abcdefghijklmnop/uploads',
      '/api/imports/abcdefghijklmnop/publish',
      '/api/importsx/uploads/abc',
    ])
      expect([path, unstable_doesMiddlewareMatch({ config, url: path })]).toEqual([path, true])
    for (const path of ['/api/imports', '/api/imports/abcdefghijklmnop'])
      expect(gateRequest(plain(path, 'GET'))).toBeNull()
    expect(gateRequest(plain('/api/imports/abcdefghijklmnop/publish', 'POST'))).toBeNull()
    // Whole path segments only: a look-alike prefix is gated like any other API path.
    for (const path of ['/api/importsx', '/api/importsx/uploads/abc', '/api/scenesx'])
      expect([path, gateRequest(plain(path, 'GET'))?.status]).toEqual([path, 401])
  })
})

describe('declaring a job', () => {
  test('needs the admin session or the scene API token, and records which', async () => {
    const store = await useStore()
    const files = [{ path: 'model.blend', role: 'primary', bytes: 10 }]
    expect(
      (await createRoute.POST(json('/api/imports', 'POST', { profile: 'balanced', files }, {})))
        .status,
    ).toBe(401)
    const wrong = { authorization: 'Bearer not-the-scene-token' }
    expect(
      (await createRoute.POST(json('/api/imports', 'POST', { profile: 'balanced', files }, wrong)))
        .status,
    ).toBe(401)

    const byAdmin = await declare(files)
    expect(byAdmin.job.state).toBe('uploading')
    expect(byAdmin.uploads[0]?.url).toBe(`/api/imports/uploads/${byAdmin.uploads[0]?.uploadId}`)
    expect(byAdmin.uploads[0]?.token).toMatch(/^[A-Za-z0-9_-]{43}$/)

    const response = await createRoute.POST(
      json('/api/imports', 'POST', { profile: 'balanced', files, principal: 'admin' }, sceneBearer),
    )
    expect(response.status).toBe(201)
    const byAgent = (await response.json()) as Created
    expect(response.headers.get('cache-control')).toBe('no-store')
    // An upload capability is not a scene API credential.
    const withUploadToken = { authorization: `Bearer ${byAdmin.uploads[0]?.token}` }
    expect(
      (
        await createRoute.POST(
          json('/api/imports', 'POST', { profile: 'balanced', files }, withUploadToken),
        )
      ).status,
    ).toBe(401)
    expect(store.getImportJob(byAgent.job.id)?.state).toBe('uploading')
    const db = new Database(join(dir, 'pascal.db'), { readonly: true })
    const principals = (
      db.query('SELECT id, principal FROM import_jobs ORDER BY created_at, rowid').all() as {
        id: string
        principal: string
      }[]
    ).map((row) => [row.id, row.principal])
    db.close()
    expect(principals).toEqual([
      [byAdmin.job.id, 'admin'],
      [byAgent.job.id, 'scene-token'],
    ])
  })

  test('answers 415, 400 and 413 for bodies it cannot take', async () => {
    await useStore()
    const ok = { path: 'model.blend', role: 'primary', bytes: 10 }
    const text = new Request(`${ORIGIN}/api/imports`, {
      method: 'POST',
      headers: { host: 'pascal.example', 'content-type': 'text/plain', ...cookie() },
      body: '{}',
    })
    expect((await createRoute.POST(text)).status).toBe(415)
    const broken = new Request(`${ORIGIN}/api/imports`, {
      method: 'POST',
      headers: { host: 'pascal.example', 'content-type': 'application/json', ...cookie() },
      body: '{"profile":',
    })
    expect((await createRoute.POST(broken)).status).toBe(400)
    const cases: [unknown, number, string][] = [
      [[{ ...ok, path: '../x' }], 400, 'invalid_path'],
      [[{ ...ok, bytes: 16 * 1024 * 1024 + 1 }], 413, 'file_too_large'],
      [[{ ...ok, role: 'dependency' }], 400, 'primary_count'],
    ]
    for (const [files, status, error] of cases) {
      const response = await createRoute.POST(
        json('/api/imports', 'POST', { profile: 'balanced', files }, cookie()),
      )
      expect([response.status, ((await response.json()) as { error: string }).error]).toEqual([
        status,
        error,
      ])
    }
    const huge = json(
      '/api/imports',
      'POST',
      { profile: 'balanced', files: [ok], pad: 'x'.repeat(200 * 1024) },
      cookie(),
    )
    expect((await createRoute.POST(huge)).status).toBe(413)
  })
})

describe('uploading a file', () => {
  test('streams in with the capability: 201 first, 200 for a repeat, and the job queues', async () => {
    await useStore()
    const model = bytesOf(40 * 1024)
    const created = await declare([
      { path: 'model.blend', role: 'primary', bytes: model.byteLength, sha256: sha(model) },
    ])
    const upload = created.uploads[0] as Created['uploads'][number]
    const first = await put(upload, model)
    expect(first.status).toBe(201)
    expect(await first.json()).toEqual({
      upload: {
        uploadId: upload.uploadId,
        fileId: upload.fileId,
        bytes: model.byteLength,
        sha256: sha(model),
      },
      job: { id: created.job.id, state: 'queued' },
    })
    expect((await put(upload, model)).status).toBe(200)
    const view = await jobRoute.GET(
      plain(`/api/imports/${created.job.id}`, 'GET', cookie()),
      params({ jobId: created.job.id }),
    )
    expect(((await view.json()) as { job: { state: string } }).job.state).toBe('queued')
  })

  test('takes the capability only from the Authorization header', async () => {
    await useStore()
    const model = bytesOf(1000)
    const created = await declare([{ path: 'model.blend', role: 'primary', bytes: 1000 }])
    const upload = created.uploads[0] as Created['uploads'][number]
    const attempts: [string, Record<string, string>, number, string][] = [
      [upload.url, {}, 401, 'unauthorized'],
      [upload.url, cookie(), 401, 'unauthorized'],
      [upload.url, sceneBearer, 401, 'invalid_token'],
      [upload.url, { authorization: `Basic ${upload.token}` }, 401, 'unauthorized'],
      [`${upload.url}?token=${upload.token}`, {}, 400, 'query_not_allowed'],
      [`${upload.url}?x=1`, { authorization: `Bearer ${upload.token}` }, 400, 'query_not_allowed'],
      [
        '/api/imports/uploads/zzzzzzzzzzzzzzzz',
        { authorization: `Bearer ${upload.token}` },
        404,
        'not_found',
      ],
    ]
    for (const [url, headers, status, error] of attempts) {
      const feed = body(model)
      const request = new Request(`${ORIGIN}${url}`, {
        method: 'PUT',
        headers: { host: 'pascal.example', ...headers },
        body: feed.stream,
        duplex: 'half',
      } as RequestInit)
      const uploadId = url.split('/').pop()?.split('?')[0] as string
      const response = await uploadRoute.PUT(request, params({ uploadId }))
      expect([
        url.slice(0, 40),
        response.status,
        ((await response.json()) as { error: string }).error,
      ]).toEqual([url.slice(0, 40), status, error])
      if (status === 401) expect(response.headers.get('www-authenticate')).toStartWith('Bearer')
      expect(feed.pulls).toBe(0)
    }
    // The scheme is case-insensitive.
    expect((await put(upload, model, upload.token, 'bearer')).status).toBe(201)
  })

  test('answers 413 for a declared length over the limit without reading the body', async () => {
    await useStore()
    const created = await declare([{ path: 'model.blend', role: 'primary', bytes: 1000 }])
    const upload = created.uploads[0] as Created['uploads'][number]
    const feed = body(bytesOf(2000))
    const response = await uploadRoute.PUT(
      putRequest(upload.url, upload.token, feed.stream, 32 * 1024 * 1024),
      params({ uploadId: upload.uploadId }),
    )
    expect(response.status).toBe(413)
    expect(feed.pulls).toBe(0)
    const chunked = await uploadRoute.PUT(
      putRequest(upload.url, upload.token, body(bytesOf(5000)).stream),
      params({ uploadId: upload.uploadId }),
    )
    expect([chunked.status, ((await chunked.json()) as { error: string }).error]).toEqual([
      413,
      'too_large',
    ])
  })

  test('answers 507 when the volume is short of space and 409 once a capability failed', async () => {
    await useStore({ freeBytes: async () => 1024 })
    const created = await declare([{ path: 'model.blend', role: 'primary', bytes: 1000 }])
    const upload = created.uploads[0] as Created['uploads'][number]
    expect((await put(upload, bytesOf(1000))).status).toBe(507)

    await useStore()
    const again = await declare([
      { path: 'model.blend', role: 'primary', bytes: 1000, sha256: '0'.repeat(64) },
    ])
    const target = again.uploads[0] as Created['uploads'][number]
    expect((await put(target, bytesOf(1000))).status).toBe(422)
    const closed = await put(target, bytesOf(1000))
    expect([closed.status, ((await closed.json()) as { error: string }).error]).toEqual([
      409,
      'upload_closed',
    ])
  })

  test('a new capability comes from the job owner, never from the old token', async () => {
    await useStore()
    const model = bytesOf(1000)
    const created = await declare([{ path: 'model.blend', role: 'primary', bytes: 1000 }])
    const upload = created.uploads[0] as Created['uploads'][number]
    const reissue = (headers: Record<string, string>) =>
      reissueRoute.POST(
        json(`/api/imports/${created.job.id}/uploads`, 'POST', { fileId: upload.fileId }, headers),
        params({ jobId: created.job.id }),
      )
    expect((await reissue({ authorization: `Bearer ${upload.token}` })).status).toBe(401)
    const response = await reissue(cookie())
    expect(response.status).toBe(201)
    const { upload: fresh } = (await response.json()) as { upload: Created['uploads'][number] }
    expect(fresh.fileId).toBe(upload.fileId)
    expect(fresh.token).not.toBe(upload.token)
    expect((await put(upload, model)).status).toBe(409)
    expect((await put(fresh, model)).status).toBe(201)
    expect((await reissue(cookie())).status).toBe(409)
  })
})

describe('load caps', () => {
  test('too many jobs taking files answers 429 with Retry-After', async () => {
    await useStore({ maxUploadingJobs: 1 })
    const files = [{ path: 'model.blend', role: 'primary', bytes: 10 }]
    await declare(files)
    const response = await createRoute.POST(
      json('/api/imports', 'POST', { profile: 'balanced', files }, cookie()),
    )
    expect([response.status, response.headers.get('retry-after')]).toEqual([429, '60'])
    expect(((await response.json()) as { error: string }).error).toBe('too_many_jobs')
  })

  test('too many bodies in flight answers 429 with Retry-After, without reading', async () => {
    await useStore({ maxActiveUploads: 0 })
    const created = await declare([{ path: 'model.blend', role: 'primary', bytes: 100 }])
    const upload = created.uploads[0] as Created['uploads'][number]
    const feed = body(bytesOf(100))
    const response = await uploadRoute.PUT(
      putRequest(upload.url, upload.token, feed.stream, 100),
      params({ uploadId: upload.uploadId }),
    )
    expect([response.status, response.headers.get('retry-after')]).toEqual([429, '5'])
    expect(feed.pulls).toBe(0)
  })
})

describe('publishing a reviewed job', () => {
  /** A job the canned runner (a test runner; no converter runs) took to review_ready. */
  async function reviewed() {
    await useStore()
    const queue = queues.at(-1)!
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
  const publish = (id: string, headers: Record<string, string>) =>
    publishRoute.POST(plain(`/api/imports/${id}/publish`, 'POST', headers), params({ jobId: id }))
  const read = async (id: string) =>
    (
      await (
        await jobRoute.GET(plain(`/api/imports/${id}`, 'GET', cookie()), params({ jobId: id }))
      ).json()
    ).job

  test('needs the session or the scene token, lists the model once, and the view follows', async () => {
    const id = await reviewed()
    expect((await read(id)).review).toMatchObject({
      publishedItemId: null,
      outputs: [
        { path: 'model.glb', role: 'master', publishes: true, preview: { state: 'missing' } },
      ],
    })
    for (const headers of [{}, { authorization: 'Bearer not-the-token' }])
      expect((await publish(id, headers)).status).toBe(401)
    const first = await publish(id, sceneBearer)
    expect(first.status).toBe(200)
    const { job, already } = await first.json()
    expect([job.state, already]).toEqual(['published', false])
    const again = await publish(id, cookie())
    expect([again.status, await again.json()]).toEqual([200, { job, already: true }])
    expect((await read(id)).review).toEqual({
      publishedItemId: job.itemId,
      outputs: [],
      report: null,
    })
  })

  test('answers 404 for an unknown job and 409 with the state for one not in review', async () => {
    await useStore()
    const { jobId } = await insertQueuedJob(queues.at(-1)!)
    const missing = await publish('zzzzzzzzzzzzzzzz', cookie())
    expect([missing.status, await missing.json()]).toEqual([404, { error: 'not_found' }])
    const queued = await publish(jobId, cookie())
    expect([queued.status, await queued.json()]).toEqual([
      409,
      { error: 'not_publishable', detail: 'queued' },
    ])
    expect((await read(jobId)).review).toBeNull()
  })
})

describe('reading and cancelling', () => {
  test('GET and DELETE need the session or scene token; an upload token is not enough', async () => {
    await useStore()
    const created = await declare([{ path: 'model.blend', role: 'primary', bytes: 1000 }])
    const id = created.job.id
    const uploadBearer = { authorization: `Bearer ${created.uploads[0]?.token}` }
    for (const headers of [{}, uploadBearer]) {
      expect(
        (await jobRoute.GET(plain(`/api/imports/${id}`, 'GET', headers), params({ jobId: id })))
          .status,
      ).toBe(401)
      expect(
        (
          await jobRoute.DELETE(
            plain(`/api/imports/${id}`, 'DELETE', headers),
            params({ jobId: id }),
          )
        ).status,
      ).toBe(401)
    }
    expect(
      (
        await jobRoute.GET(
          plain('/api/imports/zzzzzzzzzzzzzzzz', 'GET', sceneBearer),
          params({ jobId: 'zzzzzzzzzzzzzzzz' }),
        )
      ).status,
    ).toBe(404)
    expect(
      (await jobRoute.GET(plain(`/api/imports/${id}`, 'GET', sceneBearer), params({ jobId: id })))
        .status,
    ).toBe(200)
    const cancelled = await jobRoute.DELETE(
      plain(`/api/imports/${id}`, 'DELETE', sceneBearer),
      params({ jobId: id }),
    )
    expect(await cancelled.json()).toEqual({ job: { id, state: 'cancelled' } })
    expect(
      (await put(created.uploads[0] as Created['uploads'][number], bytesOf(1000))).status,
    ).toBe(409)
  })

  test('a queued job is not cancelled here', async () => {
    await useStore()
    const model = bytesOf(100)
    const created = await declare([{ path: 'model.blend', role: 'primary', bytes: 100 }])
    expect((await put(created.uploads[0] as Created['uploads'][number], model)).status).toBe(201)
    const response = await jobRoute.DELETE(
      plain(`/api/imports/${created.job.id}`, 'DELETE', cookie()),
      params({ jobId: created.job.id }),
    )
    expect([response.status, await response.json()]).toEqual([
      409,
      { error: 'not_cancellable', detail: 'queued' },
    ])
  })

  test('no response after creation, and nothing logged, carries a token', async () => {
    const logged: string[] = []
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '))
      }),
    )
    try {
      await useStore()
      const model = bytesOf(500)
      const created = await declare([
        { path: 'model.blend', role: 'primary', bytes: 500 },
        { path: 'tex.png', role: 'dependency', bytes: 500 },
      ])
      const [m, t] = created.uploads as [Created['uploads'][number], Created['uploads'][number]]
      const texts = [
        await (await put(m, model)).text(),
        await (await put(m, model)).text(),
        await (await put(t, bytesOf(10))).text(),
        await (await put(t, model)).text(),
        await (
          await jobRoute.GET(
            plain(`/api/imports/${created.job.id}`, 'GET', cookie()),
            params({ jobId: created.job.id }),
          )
        ).text(),
        await (
          await jobRoute.DELETE(
            plain(`/api/imports/${created.job.id}`, 'DELETE', cookie()),
            params({ jobId: created.job.id }),
          )
        ).text(),
      ]
      for (const text of [...texts, ...logged])
        for (const token of [m.token, t.token]) expect(text).not.toContain(token)
      expect(texts[4]).not.toContain(dir)
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })
})

describe('GET /api/imports/<job> for a 2D drawing', () => {
  test('a drawing that failed for want of 3D faces answers how to model it from its plan', async () => {
    await useStore()
    const view = async (path: string, detail: string) => {
      const created = await declare([{ path, role: 'primary', bytes: 1000 }])
      const db = await openSqliteDatabase(join(dir, 'pascal.db'))
      transitionJob(db, created.job.id, 'uploading', 'failed', Date.now(), {
        errorCode: 'converter_output_invalid',
        errorDetail: detail,
      })
      db.close()
      const response = await jobRoute.GET(
        plain(`/api/imports/${created.job.id}`, 'GET', cookie()),
        params({ jobId: created.job.id }),
      )
      expect(response.status).toBe(200)
      return (await response.json()) as { job: { state: string }; next?: string }
    }
    const flat = await view('plans/ground.dxf', `${NO_3D_FACES_DETAIL} (solids, regions, bodies)`)
    expect(flat.job.state).toBe('failed')
    expect(flat.next).toBe(FLAT_DRAWING_NEXT)
    expect(
      Object.keys(await view('plans/ground.dxf', 'result.json lists an output path twice')),
    ).toEqual(['job'])
  })
})
