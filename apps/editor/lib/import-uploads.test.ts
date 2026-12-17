import { describe, expect, test } from 'bun:test'
import type { ImportRefusal, IssuedUploadWithUrl, UploadOptions } from './import-client'
import { ImportUploads } from './import-uploads'

const issued = (fileId: string, path: string, bytes: number, uploadId = `u-${fileId}`) =>
  ({
    uploadId,
    fileId,
    path,
    role: 'primary',
    bytes,
    token: `token-${uploadId}`,
    expiresAt: 0,
    url: `/api/imports/uploads/${uploadId}`,
  }) satisfies IssuedUploadWithUrl

const refusal = (code: string, status: number): ImportRefusal => ({ ok: false, code, status })

/** Bodies the test answers one at a time, in the order the queue sends them. */
function scripted() {
  const sends: {
    upload: IssuedUploadWithUrl
    options: UploadOptions
    answer: (result: Awaited<ReturnType<ImportUploads['start']>> | unknown) => void
  }[] = []
  const waiters: (() => void)[] = []
  const reissued: string[] = []
  let reissueAnswer: (fileId: string) => unknown = (fileId) => ({
    ok: true,
    upload: issued(fileId, 'x', 4, `again-${fileId}`),
  })
  const queue = new ImportUploads({
    uploadFile: (upload, _body, options = {}) =>
      new Promise((resolve) => {
        options.signal?.addEventListener('abort', () =>
          resolve({ ok: false, code: 'cancelled', status: 0 }),
        )
        sends.push({ upload, options, answer: resolve as (result: unknown) => void })
        waiters.shift()?.()
      }),
    reissueUpload: async (_jobId, fileId) => {
      reissued.push(fileId)
      return reissueAnswer(fileId) as never
    },
  })
  const nextSend = async () => {
    if (sends.length) return sends.shift() as (typeof sends)[number]
    await new Promise<void>((resolve) => waiters.push(resolve))
    return sends.shift() as (typeof sends)[number]
  }
  return {
    queue,
    nextSend,
    reissued,
    setReissue: (answer: typeof reissueAnswer) => {
      reissueAnswer = answer
    },
    files: (jobId: string) => queue.getSnapshot().get(jobId) ?? [],
  }
}

const ok = { ok: true, job: { id: 'job', state: 'uploading' } }
const blob = (n: number) => new Blob([new Uint8Array(n)])

describe('sending a job’s files', () => {
  test('one at a time, with progress, until each has an outcome', async () => {
    const s = scripted()
    const done = s.queue.start('job', [
      { upload: issued('f1', 'model.obj', 4), file: blob(4) },
      { upload: issued('f2', 'model.mtl', 2), file: blob(2) },
    ])
    const first = await s.nextSend()
    expect(first.upload.fileId).toBe('f1')
    expect(s.files('job').map((f) => f.status)).toEqual(['sending', 'waiting'])
    first.options.onProgress?.(3, 4)
    expect(s.files('job')[0]).toMatchObject({ status: 'sending', sent: 3 })
    first.answer(ok)
    const second = await s.nextSend()
    expect(s.files('job').map((f) => f.status)).toEqual(['received', 'sending'])
    second.answer(refusal('stalled', 408))
    await done
    expect(s.files('job')[1]).toMatchObject({
      status: 'failed',
      refusal: { code: 'stalled', status: 408 },
    })
    // The snapshot never carries a capability or the file's bytes.
    expect(JSON.stringify([...s.queue.getSnapshot()])).not.toContain('token-')
  })

  test('an expired capability is replaced on retry and the file sent again', async () => {
    const s = scripted()
    const done = s.queue.start('job', [{ upload: issued('f1', 'chair.step', 4), file: blob(4) }])
    ;(await s.nextSend()).answer(refusal('token_expired', 401))
    await done
    expect(s.files('job')[0]?.refusal?.code).toBe('token_expired')

    const retried = s.queue.retry('job', 'f1')
    const again = await s.nextSend()
    expect(s.reissued).toEqual(['f1'])
    expect(again.upload.uploadId).toBe('again-f1')
    again.answer(ok)
    await retried
    expect(s.files('job')[0]).toMatchObject({ status: 'received', sent: 4, refusal: null })
  })

  test('a reissue the server refuses is shown on the file', async () => {
    const s = scripted()
    const done = s.queue.start('job', [{ upload: issued('f1', 'chair.step', 4), file: blob(4) }])
    ;(await s.nextSend()).answer(refusal('network', 0))
    await done
    s.setReissue(() => refusal('job_not_uploading', 409))
    await s.queue.retry('job', 'f1')
    expect(s.files('job')[0]).toMatchObject({
      status: 'failed',
      refusal: { code: 'job_not_uploading' },
    })
  })

  test('abort stops the body in flight and the files still waiting', async () => {
    const s = scripted()
    const done = s.queue.start('job', [
      { upload: issued('f1', 'a.obj', 4), file: blob(4) },
      { upload: issued('f2', 'b.png', 4), file: blob(4) },
    ])
    const first = await s.nextSend()
    s.queue.abort('job')
    await done
    expect(first.options.signal?.aborted).toBe(true)
    expect(s.files('job').map((f) => [f.status, f.refusal?.code])).toEqual([
      ['failed', 'cancelled'],
      ['failed', 'cancelled'],
    ])
  })

  test('listeners hear every change and can unsubscribe', async () => {
    const s = scripted()
    let heard = 0
    const unsubscribe = s.queue.subscribe(() => heard++)
    const done = s.queue.start('job', [{ upload: issued('f1', 'a.obj', 4), file: blob(4) }])
    ;(await s.nextSend()).answer(ok)
    await done
    expect(heard).toBeGreaterThanOrEqual(3)
    unsubscribe()
    const before = heard
    s.queue.abort('job')
    expect(heard).toBe(before)
  })
})
