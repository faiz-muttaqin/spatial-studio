import type { ImportJobState, ImportJobView, ImportRefusal, ImportResult } from './import-client'

/**
 * States a job leaves on its own, so a page following it reads again. The others wait for a
 * person (`review_ready`), for a retry or retention (`failed`), or are final.
 */
export const MOVING_STATES: ReadonlySet<ImportJobState> = new Set([
  'uploading',
  'validating',
  'queued',
  'running',
  'publishing',
])

/** First wait after a read, growing by half each time the state stays the same, up to the cap. */
export const FIRST_POLL_MS = 2_000
export const MAX_POLL_MS = 15_000

/** Refusals that no later read will change: the job is gone or the session ended. */
const STOP_CODES = new Set(['not_found', 'unauthorized'])

export interface FollowOptions {
  load: (signal: AbortSignal) => Promise<ImportResult<{ job: ImportJobView }>>
  onJob: (job: ImportJobView) => void
  onRefusal?: (refusal: ImportRefusal) => void
  /** The page's document: reads pause while it is hidden and resume when it shows again. */
  document: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>
  setTimer?: (run: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
}

/**
 * Reads one job until it stops moving, gently: 2 s after a change, then up to 15 s apart while
 * nothing changes. Nothing is read while the page is hidden, and the first read after it shows
 * again is immediate. Returns `stop`, which also aborts a read in flight.
 */
export function followImportJob(options: FollowOptions): () => void {
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms))
  const clearTimer =
    options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>))
  const doc = options.document
  let timer: unknown = null
  let reading: AbortController | null = null
  let delay = FIRST_POLL_MS
  let lastState: ImportJobState | null = null
  let stopped = false

  const cancelPending = () => {
    if (timer !== null) clearTimer(timer)
    timer = null
    reading?.abort()
    reading = null
  }
  const stop = () => {
    stopped = true
    cancelPending()
    doc.removeEventListener('visibilitychange', onVisibility)
  }
  const schedule = (ms: number) => {
    if (stopped || doc.visibilityState === 'hidden') return
    timer = setTimer(() => {
      timer = null
      void read()
    }, ms)
  }
  async function read() {
    if (stopped || doc.visibilityState === 'hidden') return
    const controller = new AbortController()
    reading = controller
    const result = await options.load(controller.signal)
    if (reading !== controller || stopped) return
    reading = null
    if (!result.ok) {
      if (result.code === 'cancelled') return
      options.onRefusal?.(result)
      if (STOP_CODES.has(result.code)) return stop()
      const wait = (result.retryAfterSeconds ?? 0) * 1000
      delay = Math.min(Math.max(delay * 1.5, wait), MAX_POLL_MS)
      return schedule(Math.max(delay, wait))
    }
    const { job } = result
    options.onJob(job)
    if (!MOVING_STATES.has(job.state)) return stop()
    delay = job.state === lastState ? Math.min(delay * 1.5, MAX_POLL_MS) : FIRST_POLL_MS
    lastState = job.state
    schedule(delay)
  }
  function onVisibility() {
    cancelPending()
    if (doc.visibilityState === 'hidden') return
    delay = FIRST_POLL_MS
    void read()
  }

  doc.addEventListener('visibilitychange', onVisibility)
  void read()
  return stop
}
