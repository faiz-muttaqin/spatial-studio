import { afterEach, describe, expect, test } from 'bun:test'
import {
  canRetryUpload,
  declareImport,
  type ImportLimits,
  type ImportRefusal,
  type IssuedUploadWithUrl,
  listImports,
  reissueUpload,
  selectionProblems,
  uploadFile,
} from './import-client'
import { asRequest, FakeUploadRequest, json, routeFetch } from './import-test-doubles'

const MiB = 1024 * 1024
const LIMITS: ImportLimits = {
  maxFileBytes: 16 * MiB,
  maxJobBytes: 16 * MiB,
  maxFilesPerJob: 64,
  uploadTokenTtlMs: 15 * 60_000,
}

const upload: IssuedUploadWithUrl = {
  uploadId: 'abcdefghijklmnop',
  fileId: 'qrstuvwxyz012345',
  path: 'chair.step',
  role: 'primary',
  bytes: 8,
  token: 'capability-token-for-tests',
  expiresAt: 0,
  url: '/api/imports/uploads/abcdefghijklmnop',
}
const body = new Blob([new Uint8Array(8)])

let restore = () => {}
afterEach(() => {
  restore()
  restore = () => {}
  FakeUploadRequest.made = []
})

async function sendWith(
  answer: (request: FakeUploadRequest) => void,
  options: { signal?: AbortSignal; onProgress?: (sent: number, total: number) => void } = {},
) {
  const request = new FakeUploadRequest()
  const result = uploadFile(upload, body, { ...options, createRequest: () => asRequest(request) })
  await request.sent
  answer(request)
  return { request, result: await result }
}

describe('uploading one file', () => {
  test('PUTs the bytes with the capability in Authorization only and reports progress', async () => {
    const progress: [number, number][] = []
    const { request, result } = await sendWith(
      (r) => {
        r.progress(3, 8)
        r.progress(8, 8)
        r.respond(201, { upload: {}, job: { id: 'job', state: 'queued' } })
      },
      { onProgress: (sent, total) => progress.push([sent, total]) },
    )
    expect(request.method).toBe('PUT')
    expect(request.url).toBe(upload.url)
    expect(request.url).not.toContain(upload.token)
    expect(request.headers.authorization).toBe(`Bearer ${upload.token}`)
    expect(request.body).toBe(body)
    expect(progress).toEqual([
      [3, 8],
      [8, 8],
      [8, 8],
    ])
    expect(result).toEqual({ ok: true, job: { id: 'job', state: 'queued' } })
  })

  const refusals: [string, number, unknown, Record<string, string>, Partial<ImportRefusal>][] = [
    ['an expired capability', 401, { error: 'token_expired' }, {}, { code: 'token_expired' }],
    ['a wrong capability', 401, { error: 'invalid_token' }, {}, { code: 'invalid_token' }],
    ['the idle timeout', 408, { error: 'stalled' }, {}, { code: 'stalled' }],
    ['a body over its size', 413, { error: 'too_large' }, {}, { code: 'too_large' }],
    ['a proxy’s own 413 page', 413, '<html>413</html>', {}, { code: 'too_large' }],
    [
      'too many bodies at once',
      429,
      { error: 'too_many_uploads' },
      { 'Retry-After': '5' },
      { code: 'too_many_uploads', retryAfterSeconds: 5 },
    ],
    ['a used capability', 409, { error: 'upload_closed', detail: 'failed' }, {}, {}],
    ['a full disk', 507, { error: 'insufficient_storage' }, {}, {}],
  ]
  for (const [name, status, answer, headers, expected] of refusals)
    test(`answers ${name} (${status}) as a refusal with its code`, async () => {
      const { result } = await sendWith((r) => r.respond(status, answer, headers))
      expect(result).toMatchObject({ ok: false, status, ...expected })
      if (typeof answer === 'object' && answer && 'error' in answer)
        expect((result as ImportRefusal).code).toBe((answer as { error: string }).error)
    })

  test('a dropped connection is a network refusal', async () => {
    const { result } = await sendWith((r) => r.fail())
    expect(result).toEqual({ ok: false, code: 'network', status: 0 })
  })

  test('aborting the signal stops the request mid-body', async () => {
    const controller = new AbortController()
    const { request, result } = await sendWith(
      (r) => {
        r.progress(4, 8)
        controller.abort()
      },
      { signal: controller.signal },
    )
    expect(request.aborted).toBe(true)
    expect(result).toEqual({ ok: false, code: 'cancelled', status: 0 })
  })

  test('an already aborted signal sends nothing', async () => {
    const controller = new AbortController()
    controller.abort()
    let made = 0
    const result = await uploadFile(upload, body, {
      signal: controller.signal,
      createRequest: () => {
        made++
        return asRequest(new FakeUploadRequest())
      },
    })
    expect(result).toMatchObject({ code: 'cancelled' })
    expect(made).toBe(0)
  })
})

describe('the JSON routes', () => {
  test('declare sends the profile and files and reads a too_many_files or 429 refusal', async () => {
    const answers = [
      json({ error: 'too_many_files', detail: 'at most 64 files' }, 400),
      json({ error: 'too_many_jobs' }, 429, { 'Retry-After': '60' }),
      json({ error: 'unauthorized' }, 401),
    ]
    const routed = routeFetch([() => answers.shift()])
    restore = routed.restore
    const files = [{ path: 'a.step', role: 'primary' as const, bytes: 1 }]
    expect(await declareImport('balanced', files)).toEqual({
      ok: false,
      code: 'too_many_files',
      status: 400,
      detail: 'at most 64 files',
    })
    expect(await declareImport('balanced', files)).toEqual({
      ok: false,
      code: 'too_many_jobs',
      status: 429,
      retryAfterSeconds: 60,
    })
    expect(await declareImport('balanced', files)).toMatchObject({ code: 'unauthorized' })
    const sent = routed.calls[0] as Request
    expect([sent.method, new URL(sent.url).pathname]).toEqual(['POST', '/api/imports'])
    expect(await sent.json()).toEqual({ profile: 'balanced', files })
  })

  test('reissue asks the job route for the file, and the list reads jobs and limits', async () => {
    const routed = routeFetch([
      (request) =>
        request.method === 'POST'
          ? json({ upload: { ...upload, uploadId: 'zzzzzzzzzzzzzzzz' } }, 201)
          : json({ jobs: [], limits: LIMITS }),
    ])
    restore = routed.restore
    const issued = await reissueUpload('job0000000000000', upload.fileId)
    expect(issued).toMatchObject({ ok: true, upload: { uploadId: 'zzzzzzzzzzzzzzzz' } })
    const sent = routed.calls[0] as Request
    expect(new URL(sent.url).pathname).toBe('/api/imports/job0000000000000/uploads')
    expect(await sent.json()).toEqual({ fileId: upload.fileId })
    expect(await listImports()).toEqual({ ok: true, jobs: [], limits: LIMITS })
  })

  test('a failed fetch is a network refusal', async () => {
    const previous = globalThis.fetch
    globalThis.fetch = (async () => {
      throw new TypeError('Failed to fetch')
    }) as unknown as typeof fetch
    restore = () => (globalThis.fetch = previous)
    expect(await listImports()).toEqual({ ok: false, code: 'network', status: 0 })
  })
})

describe('what a new capability can fix', () => {
  test('an expired, used or dropped body can be retried; a changed file or closed job cannot', () => {
    const refusal = (code: string): ImportRefusal => ({ ok: false, code, status: 0 })
    for (const code of [
      'token_expired',
      'invalid_token',
      'upload_closed',
      'stalled',
      'network',
      'too_many_uploads',
    ])
      expect([code, canRetryUpload(refusal(code))]).toEqual([code, true])
    for (const code of ['too_large', 'length_mismatch', 'job_not_uploading', 'cancelled'])
      expect([code, canRetryUpload(refusal(code))]).toEqual([code, false])
  })
})

describe('checking a selection before declaring', () => {
  const file = (name: string, size = 10) => ({ name, size })

  test('a valid selection has no problems, decomposed names included', () => {
    expect(selectionProblems([file('chair.obj'), file('Café.png')], LIMITS)).toEqual([])
  })

  test('too many files, a file over the limit and a job over the limit are each reported', () => {
    const many = Array.from({ length: 65 }, (_, i) => file(`part-${i}.stl`))
    expect(selectionProblems(many, LIMITS)).toEqual([
      { code: 'too_many_files', count: 65, max: 64 },
    ])
    expect(selectionProblems([file('big.step', 17 * MiB)], LIMITS)).toEqual([
      { code: 'file_too_large', name: 'big.step', bytes: 17 * MiB, max: 16 * MiB },
    ])
    expect(selectionProblems([file('a.step', 10 * MiB), file('b.png', 10 * MiB)], LIMITS)).toEqual([
      { code: 'job_too_large', bytes: 20 * MiB, max: 16 * MiB },
    ])
  })

  test('names the server cannot store, or that collide, are reported', () => {
    expect(
      selectionProblems(
        [file('..'), file('a\u0001.obj'), file('Tex.PNG'), file('tex.png')],
        LIMITS,
      ),
    ).toEqual([
      { code: 'invalid_name', name: '..' },
      { code: 'invalid_name', name: 'a\u0001.obj' },
      { code: 'duplicate_name', name: 'tex.png' },
    ])
  })
})
