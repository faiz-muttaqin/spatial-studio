import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WorkspaceItems } from '../../storage/workspace-items'
import { attemptDir, jobDir } from '../contract'
import { DEFAULT_RECONCILE } from '../queue/housekeeping'
import type { ImportQueue } from '../queue/store'
import {
  consistencyProblems,
  GIT_SHA,
  insertQueuedJob,
  makeBarrier,
  openQueue,
  runChild,
  setJobState,
  tempDir,
} from '../queue/test-support/fixtures'
import { cannedRunner, MODEL_BYTES } from '../queue/test-support/runners'
import { ImportWorker } from '../worker/loop'
import { PREVIEW_PX, type PreviewRenderer } from './preview'
import { type PublishResult, publishImportJob } from './publish'
import { cubeGlb, solidPng } from './test-support/models'
import { importReview } from './view'

// Separate processes on a shared machine: generous limits, hooks included.
setDefaultTimeout(120_000)

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
const PNG = solidPng(PREVIEW_PX, PREVIEW_PX)
const drawing: PreviewRenderer = { render: async () => PNG }
/** Past housekeeping's 30 minutes for a publication, so it returns the job to review. */
const PAST_PUBLISHING = () => Date.now() + DEFAULT_RECONCILE.publishingTimeoutMs + 60_000

let dir: string
let cleanup: () => void
let databasePath: string
let queue: ImportQueue
let library: WorkspaceItems

beforeEach(async () => {
  ;({ dir, cleanup } = tempDir('import-publish-'))
  databasePath = join(dir, 'scenes.db')
  queue = await openQueue(databasePath)
  library = new WorkspaceItems(databasePath)
})

afterEach(() => {
  queue.close()
  cleanup()
})

/** A job taken through the canned runner (no converter runs) to `review_ready`. */
async function reviewed(options: { delivery?: Uint8Array; preview?: PreviewRenderer } = {}) {
  const { jobId } = await insertQueuedJob(queue, {
    files: [{ path: 'furniture/Office chair.blend', content: 'source bytes' }],
  })
  await new ImportWorker({
    queue,
    runner: cannedRunner('succeed', { delivery: options.delivery }),
    applicationGitSha: GIT_SHA,
    preview: options.preview ?? drawing,
  }).runOnce()
  expect(queue.getJob(jobId)!.state).toBe('review_ready')
  return jobId
}

const listings = () =>
  existsSync(`${databasePath}.items`)
    ? readdirSync(`${databasePath}.items`).filter((name) => !name.startsWith('.'))
    : []
const listing = (id: string) =>
  JSON.parse(readFileSync(join(`${databasePath}.items`, id), 'utf8')) as {
    name: string
    dimensions: number[]
    offset: number[]
    src: string
    thumbnail: string
  }
const stored = (url: string) =>
  new Uint8Array(readFileSync(join(`${databasePath}.artifacts`, url.replace('artifact://', ''))))
const ok = (result: PublishResult) => {
  if (!result.ok) throw new Error(JSON.stringify(result))
  return result
}

/** A library whose `save` waits until the test lets it go, so a test can act mid-publication. */
function heldLibrary() {
  let release!: () => void
  let entered!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const saving = new Promise<void>((resolve) => {
    entered = resolve
  })
  const held = {
    save: async (...args: Parameters<WorkspaceItems['save']>) => {
      entered()
      await gate
      return library.save(...args)
    },
  } as unknown as WorkspaceItems
  return { held, saving, release }
}

describe('publication into the workspace library', () => {
  test('lists the reviewed model once, its bytes the admitted ones, then tidies the job', async () => {
    const jobId = await reviewed()
    const published = ok(await publishImportJob(queue, library, jobId))
    expect(published.already).toBe(false)
    expect(queue.getJob(jobId)).toMatchObject({
      state: 'published',
      published_item_id: published.itemId,
      error_code: null,
    })
    expect(listings()).toEqual([published.itemId])
    const item = listing(published.itemId)
    expect(item).toMatchObject({
      name: 'Office chair',
      dimensions: [1, 1, 1],
      offset: [0, 0, 0],
    })
    // The library holds exactly the bytes admission checked, under their own hash, and the preview.
    expect(item.src).toBe(`artifact://${sha256(MODEL_BYTES)}`)
    expect(sha256(stored(item.src))).toBe(sha256(MODEL_BYTES))
    expect(stored(item.thumbnail)).toEqual(PNG)
    expect((await library.list()).map((i) => i.id)).toEqual([published.itemId])
    // Ephemeral retention: the converted files and the source are gone, the record stays.
    expect(existsSync(jobDir(queue.root, jobId))).toBe(false)
    expect(queue.listFiles(jobId).every((f) => f.state === 'deleted')).toBe(true)
    expect(await importReview(queue, jobId)).toEqual({
      publishedItemId: published.itemId,
      outputs: [],
      report: null,
    })
    expect(consistencyProblems(queue, Date.now())).toEqual([])
  })

  test('is idempotent: a published job answers its item again and lists nothing more', async () => {
    const jobId = await reviewed()
    const first = ok(await publishImportJob(queue, library, jobId))
    expect(await publishImportJob(queue, library, jobId)).toEqual({
      ok: true,
      itemId: first.itemId,
      already: true,
    })
    expect(listings()).toEqual([first.itemId])
  })

  test('the delivery file is the one listed, and the view says so until it is published', async () => {
    const delivery = cubeGlb([0.5, 0.25, 0.4])
    const jobId = await reviewed({ delivery })
    const view = await importReview(queue, jobId)
    expect(view?.outputs.map((o) => [o.role, o.publishes, o.preview.state])).toEqual([
      ['master', false, 'ready'],
      ['delivery-desktop', true, 'ready'],
    ])
    const item = listing(ok(await publishImportJob(queue, library, jobId)).itemId)
    expect(item.src).toBe(`artifact://${sha256(delivery)}`)
    expect(item.dimensions).toEqual([0.5, 0.25, 0.4])
  })

  test('without a preview the item is listed with the generic picture', async () => {
    const jobId = await reviewed({ preview: { render: async () => new Uint8Array(4) } })
    expect((await importReview(queue, jobId))?.outputs[0]?.preview).toMatchObject({
      state: 'missing',
      reason: 'render_failed',
    })
    const item = listing(ok(await publishImportJob(queue, library, jobId)).itemId)
    expect(item.thumbnail).toBe('/icons/cube.webp')
  })

  test('only a job in review can be published', async () => {
    expect(await publishImportJob(queue, library, 'not an id')).toEqual({
      ok: false,
      code: 'not_found',
    })
    expect(await publishImportJob(queue, library, 'a'.repeat(32))).toEqual({
      ok: false,
      code: 'not_found',
    })
    const { jobId } = await insertQueuedJob(queue)
    expect(await publishImportJob(queue, library, jobId)).toEqual({
      ok: false,
      code: 'not_publishable',
      state: 'queued',
    })
    setJobState(queue, jobId, 'publishing')
    expect(await publishImportJob(queue, library, jobId)).toEqual({
      ok: false,
      code: 'publish_in_progress',
    })
    expect(listings()).toEqual([])
  })

  test('an output changed on disk after review fails the job; nothing is listed', async () => {
    const jobId = await reviewed()
    const attempt = queue.listAttempts(jobId)[0]!
    const path = join(attemptDir(queue.root, jobId, attempt.id), 'output', 'model.glb')
    chmodSync(path, 0o640)
    writeFileSync(path, cubeGlb([2, 2, 2]))
    expect(await publishImportJob(queue, library, jobId)).toMatchObject({
      ok: false,
      code: 'publish_failed',
      state: 'failed',
      error: { code: 'manifest_mismatch' },
    })
    expect(queue.getJob(jobId)).toMatchObject({ state: 'failed', error_code: 'manifest_mismatch' })
    expect(listings()).toEqual([])
  })

  test('a library that cannot be written puts the job back in review, to be published again', async () => {
    const jobId = await reviewed()
    writeFileSync(`${databasePath}.items`, 'not a directory')
    expect(await publishImportJob(queue, library, jobId)).toMatchObject({
      ok: false,
      code: 'publish_failed',
      state: 'review_ready',
      error: { code: 'internal_error' },
    })
    expect(queue.getJob(jobId)!.state).toBe('review_ready')
    rmSync(`${databasePath}.items`)
    const published = ok(await publishImportJob(queue, library, jobId))
    expect(listings()).toEqual([published.itemId])
    expect(queue.getJob(jobId)).toMatchObject({ state: 'published', error_code: null })
  })
})

describe('publication racing the rest of the queue', () => {
  test('a second publication while the first is writing is told it is in progress', async () => {
    const jobId = await reviewed()
    const { held, saving, release } = heldLibrary()
    const first = publishImportJob(queue, held, jobId)
    await saving
    expect(await publishImportJob(queue, library, jobId)).toEqual({
      ok: false,
      code: 'publish_in_progress',
    })
    release()
    expect((await first).ok).toBe(true)
    expect(listings()).toHaveLength(1)
  })

  test('a cancel or an expiry that comes first leaves nothing to publish', async () => {
    const cancelledJob = await reviewed()
    expect(queue.cancel(cancelledJob).ok).toBe(true)
    expect(await publishImportJob(queue, library, cancelledJob)).toEqual({
      ok: false,
      code: 'not_publishable',
      state: 'cancelled',
    })
    const expiredJob = await reviewed()
    const report = await queue.reconcile(queue.getJob(expiredJob)!.expires_at! + 1)
    expect(report.finishedExpired).toContain(expiredJob)
    expect(await publishImportJob(queue, library, expiredJob)).toEqual({
      ok: false,
      code: 'not_publishable',
      state: 'expired',
    })
    expect(listings()).toEqual([])
  })

  test('once publishing, neither a cancel nor an expiry can take the job', async () => {
    const jobId = await reviewed()
    // Its retention ends in a second; housekeeping gives a publication 30 minutes.
    const expiry = Date.now() + 1000
    setJobState(queue, jobId, 'review_ready', undefined, expiry)
    const { held, saving, release } = heldLibrary()
    const publishing = publishImportJob(queue, held, jobId)
    await saving
    expect(queue.cancel(jobId)).toEqual({
      ok: false,
      reason: 'not_cancellable',
      state: 'publishing',
    })
    const report = await queue.reconcile(expiry + 1)
    expect(report.finishedExpired).toEqual([])
    expect(queue.getJob(jobId)!.state).toBe('publishing')
    release()
    expect((await publishing).ok).toBe(true)
    expect(queue.getJob(jobId)!.state).toBe('published')
    expect(listings()).toHaveLength(1)
  })

  test('two processes publishing at the same instant list one item', async () => {
    const jobId = await reviewed()
    const barrier = makeBarrier(dir)
    const children = [0, 1].map(() =>
      runChild('publish', { databasePath, jobId, barrier: barrier.dir }),
    )
    await barrier.release(2)
    const results = (await Promise.all(children)).map((r) => {
      expect(r.code, r.stderr).toBe(0)
      return JSON.parse(r.stdout.trim().split('\n').at(-1)!) as PublishResult
    })
    const fresh = results.filter((r) => r.ok && !r.already)
    expect(fresh).toHaveLength(1)
    // The other was either told it was in progress or, if it came after, answered the same item.
    for (const other of results.filter((r) => r !== fresh[0]))
      expect(other).toEqual(
        other.ok
          ? { ok: true, itemId: (fresh[0] as { itemId: string }).itemId, already: true }
          : { ok: false, code: 'publish_in_progress' },
      )
    expect(listings()).toHaveLength(1)
    expect(queue.getJob(jobId)!.state).toBe('published')
  })

  test('a cancel and a publication in two processes: exactly one of them wins', async () => {
    const jobId = await reviewed()
    const barrier = makeBarrier(dir)
    const children = ['publish', 'cancel'].map((command) =>
      runChild(command, { databasePath, jobId, barrier: barrier.dir }),
    )
    await barrier.release(2)
    const [published, cancelled] = (await Promise.all(children)).map((r) => {
      expect(r.code, r.stderr).toBe(0)
      return JSON.parse(r.stdout.trim().split('\n').at(-1)!)
    })
    expect(published.ok !== cancelled.ok).toBe(true)
    expect(queue.getJob(jobId)!.state).toBe(published.ok ? 'published' : 'cancelled')
    expect(listings()).toHaveLength(published.ok ? 1 : 0)
  })
})

describe('a crash at each step of publication (separate processes)', () => {
  async function crashAt(jobId: string, step: string) {
    const result = await runChild('publish', { databasePath, jobId, crashAt: step })
    expect(result.signal, `${step}: ${result.stdout}${result.stderr}`).toBe('SIGKILL')
  }

  /** Housekeeping past its 30 minutes for a publication, then a second publication. */
  async function recoverAndPublish(jobId: string) {
    const at = PAST_PUBLISHING()
    const report = await queue.reconcile(at)
    expect(report.publishingRecovered).toEqual([jobId])
    expect(queue.getJob(jobId)!.state).toBe('review_ready')
    expect(consistencyProblems(queue, at)).toEqual([])
    return ok(await publishImportJob(queue, library, jobId))
  }

  test('after the claim, before anything is written', async () => {
    const jobId = await reviewed()
    await crashAt(jobId, 'publish:claimed')
    expect(queue.getJob(jobId)!.state).toBe('publishing')
    expect(listings()).toEqual([])
    const published = await recoverAndPublish(jobId)
    expect(listings()).toEqual([published.itemId])
    expect(sha256(stored(listing(published.itemId).src))).toBe(sha256(MODEL_BYTES))
  })

  test('with the bytes stored but no listing yet', async () => {
    const jobId = await reviewed()
    await crashAt(jobId, 'publish:claimed')
    // What a death inside the library's save leaves: the content-addressed bytes, no listing.
    await library.artifacts.put(sha256(MODEL_BYTES), MODEL_BYTES)
    const published = await recoverAndPublish(jobId)
    expect(listings()).toEqual([published.itemId])
  })

  test('with the listing written but the job not yet recorded published', async () => {
    const jobId = await reviewed()
    await crashAt(jobId, 'publish:listed')
    expect(queue.getJob(jobId)!.state).toBe('publishing')
    const [written] = listings()
    expect(written).toBeDefined()
    // Publishing again rewrites the same entry, not a second one.
    const published = await recoverAndPublish(jobId)
    expect(published.itemId).toBe(written!)
    expect(listings()).toEqual([written!])
  })

  test('after the commit, before the job is tidied', async () => {
    const jobId = await reviewed()
    await crashAt(jobId, 'publish:committed')
    const job = queue.getJob(jobId)!
    expect(job.state).toBe('published')
    expect(existsSync(jobDir(queue.root, jobId))).toBe(true)
    expect(await publishImportJob(queue, library, jobId)).toEqual({
      ok: true,
      itemId: job.published_item_id,
      already: true,
    })
    // The next reconcile applies the retention the crash skipped.
    const at = Date.now()
    await queue.reconcile(at)
    expect(existsSync(jobDir(queue.root, jobId))).toBe(false)
    expect(consistencyProblems(queue, at)).toEqual([])
    expect(listings()).toEqual([job.published_item_id!])
  })
})
