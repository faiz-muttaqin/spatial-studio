import { describe, expect, test } from 'bun:test'
import type { ImportJobState, ImportJobView, ImportRefusal, ImportResult } from './import-client'
import { FIRST_POLL_MS, followImportJob, MAX_POLL_MS } from './import-follow'

/** A document whose visibility the test sets, and timers the test fires by hand. */
function harness(answers: (ImportResult<{ job: ImportJobView }> | Promise<never>)[]) {
  const listeners = new Set<() => void>()
  const doc = {
    visibilityState: 'visible' as DocumentVisibilityState,
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  }
  const timers = new Map<number, { run: () => void; ms: number }>()
  let nextTimer = 1
  const reads: AbortSignal[] = []
  const seen: ImportJobState[] = []
  const refusals: string[] = []
  const stop = followImportJob({
    load: async (signal) => {
      reads.push(signal)
      const answer = answers.shift()
      if (!answer) throw new Error('no answer left')
      return answer
    },
    onJob: (job) => seen.push(job.state),
    onRefusal: (refusal) => refusals.push(refusal.code),
    document: doc as unknown as Document,
    setTimer: (run, ms) => {
      const id = nextTimer++
      timers.set(id, { run, ms })
      return id
    },
    clearTimer: (id) => timers.delete(id as number),
  })
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
  return {
    reads,
    seen,
    refusals,
    stop,
    listeners,
    pending: () => [...timers.values()].map((timer) => timer.ms),
    async fire() {
      const [id, timer] = [...timers][0] ?? []
      if (!id || !timer) throw new Error('no timer pending')
      timers.delete(id)
      timer.run()
      await settle()
    },
    async setVisibility(state: DocumentVisibilityState) {
      doc.visibilityState = state
      for (const listener of listeners) listener()
      await settle()
    },
    settle,
  }
}

const job = (state: ImportJobState): ImportResult<{ job: ImportJobView }> => ({
  ok: true,
  job: {
    id: 'job0000000000000',
    state,
    profile: 'balanced',
    manifestSha256: null,
    error: state === 'failed' ? { code: 'isolation_unavailable', detail: null } : null,
    createdAt: 0,
    updatedAt: 0,
    expiresAt: null,
    files: [],
    review: null,
  },
})
const refused = (code: string, retryAfterSeconds?: number): ImportRefusal => ({
  ok: false,
  code,
  status: 0,
  ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
})

describe('following a job', () => {
  test('reads at once, then gently: 2 s after a change, growing to 15 s while nothing changes', async () => {
    const h = harness([
      job('uploading'),
      job('uploading'),
      job('uploading'),
      job('validating'),
      ...Array.from({ length: 8 }, () => job('queued')),
    ])
    await h.settle()
    expect(h.seen).toEqual(['uploading'])
    expect(h.pending()).toEqual([FIRST_POLL_MS])
    await h.fire()
    expect(h.pending()).toEqual([3_000])
    await h.fire()
    expect(h.pending()).toEqual([4_500])
    await h.fire()
    expect(h.seen.at(-1)).toBe('validating')
    expect(h.pending()).toEqual([FIRST_POLL_MS])
    for (let i = 0; i < 7; i++) await h.fire()
    expect(h.pending()).toEqual([MAX_POLL_MS])
    h.stop()
  })

  for (const state of [
    'review_ready',
    'failed',
    'published',
    'cancelled',
    'expired',
  ] as ImportJobState[])
    test(`stops reading once the job is ${state}`, async () => {
      const h = harness([job('running'), job(state)])
      await h.settle()
      await h.fire()
      expect(h.seen).toEqual(['running', state])
      expect(h.pending()).toEqual([])
      expect(h.listeners.size).toBe(0)
    })

  test('reads nothing while the page is hidden and reads at once when it shows again', async () => {
    const h = harness([job('queued'), job('queued'), job('running')])
    await h.settle()
    expect(h.pending()).toEqual([FIRST_POLL_MS])
    await h.setVisibility('hidden')
    expect(h.pending()).toEqual([])
    expect(h.reads).toHaveLength(1)
    await h.setVisibility('visible')
    expect(h.reads).toHaveLength(2)
    // Same state as before: the wait grows from the first step again.
    expect(h.pending()).toEqual([FIRST_POLL_MS * 1.5])
    h.stop()
  })

  test('a page hidden from the start reads only once it shows', async () => {
    const listeners = new Set<() => void>()
    const doc = {
      visibilityState: 'hidden',
      addEventListener: (_: string, l: () => void) => listeners.add(l),
      removeEventListener: (_: string, l: () => void) => listeners.delete(l),
    }
    let reads = 0
    const stop = followImportJob({
      load: async () => {
        reads++
        return job('queued')
      },
      onJob: () => {},
      document: doc as unknown as Document,
      setTimer: () => 0,
      clearTimer: () => {},
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(reads).toBe(0)
    doc.visibilityState = 'visible'
    for (const listener of listeners) listener()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(reads).toBe(1)
    stop()
  })

  test('hiding the page or stopping aborts a read in flight and drops its answer', async () => {
    const h = harness([new Promise<never>(() => {})])
    await h.settle()
    expect(h.reads[0]?.aborted).toBe(false)
    h.stop()
    expect(h.reads[0]?.aborted).toBe(true)
    expect(h.listeners.size).toBe(0)
    expect(h.pending()).toEqual([])
  })

  test('a job that is gone, or a session that ended, stops the follow', async () => {
    for (const code of ['not_found', 'unauthorized']) {
      const h = harness([refused(code)])
      await h.settle()
      expect(h.refusals).toEqual([code])
      expect(h.pending()).toEqual([])
      expect(h.listeners.size).toBe(0)
    }
  })

  test('a passing failure keeps following, backing off and honouring Retry-After', async () => {
    const h = harness([refused('network'), refused('rate_limited', 30), job('queued')])
    await h.settle()
    expect(h.refusals).toEqual(['network'])
    expect(h.pending()).toEqual([3_000])
    await h.fire()
    expect(h.pending()).toEqual([30_000])
    await h.fire()
    expect(h.seen).toEqual(['queued'])
    h.stop()
  })
})
