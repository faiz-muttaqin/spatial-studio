/**
 * The other process in the multi-process tests: `bun child.ts <command> '<json>'`.
 *
 * - `claim`: waits for a shared start time, claims once, prints the result.
 * - `drain`: claims and fails jobs until the queue is empty, prints the job ids it took.
 * - `worker`, `cancel`, `reconcile`: run one step of the pipeline and SIGKILL themselves at the
 *   named `crashAt` point, which is how the crash tests die between two steps.
 */

import { ImportWorker } from '../../worker/loop'
import { REFUSING_RUNNER } from '../../worker/runner'
import { ImportQueue, type ImportStep } from '../store'
import { GIT_SHA, PLENTY_OF_DISK } from './fixtures'
import { cannedRunner } from './runners'

const [command, json] = process.argv.slice(2)
const args = JSON.parse(json ?? '{}') as {
  databasePath: string
  workerId?: string
  startAt?: number
  leaseMs?: number
  maxRunning?: number
  crashAt?: ImportStep
  runner?: 'refusing' | 'canned-succeed'
  jobId?: string
  now?: number
  options?: Record<string, number>
}

const onStep = (step: ImportStep) => {
  if (step === args.crashAt) process.kill(process.pid, 'SIGKILL')
}

/** Sleeps until `at`; returns how long it waited (negative when it arrived late). */
function waitUntil(at: number | undefined): number {
  if (at === undefined) return 0
  const ms = at - Date.now()
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  return ms
}

const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`)

const queue = await ImportQueue.open({
  databasePath: args.databasePath,
  freeBytes: PLENTY_OF_DISK,
  maxRunning: args.maxRunning ?? 1,
  onStep,
})

switch (command) {
  case 'claim': {
    const waitedMs = waitUntil(args.startAt)
    const result = queue.claimNext(
      args.workerId ?? `claimer-${process.pid}`,
      args.leaseMs ?? 60_000,
    )
    print(
      result.kind === 'claimed'
        ? {
            kind: result.kind,
            waitedMs,
            jobId: result.lease.jobId,
            attemptId: result.lease.attemptId,
          }
        : { kind: result.kind, waitedMs },
    )
    break
  }
  case 'drain': {
    const waitedMs = waitUntil(args.startAt)
    const taken: string[] = []
    for (;;) {
      const result = queue.claimNext(args.workerId ?? `drainer-${process.pid}`, 60_000)
      if (result.kind === 'empty') break
      if (result.kind !== 'claimed') continue
      taken.push(result.lease.jobId)
      const done = queue.complete(result.lease, {
        status: 'failed',
        code: 'internal_error',
        detail: 'drained by a race test',
      })
      if (!done.ok) throw new Error(`complete refused: ${done.reason}`)
    }
    print({ taken, waitedMs })
    break
  }
  case 'worker': {
    const worker = new ImportWorker({
      queue,
      runner: args.runner === 'canned-succeed' ? cannedRunner('succeed') : REFUSING_RUNNER,
      applicationGitSha: GIT_SHA,
      leaseMs: args.leaseMs ?? 60_000,
      workerId: args.workerId,
      onStep,
    })
    const result = await worker.runOnce()
    print({ kind: result.kind })
    break
  }
  case 'cancel':
    print(queue.cancel(args.jobId!))
    break
  case 'reconcile':
    print(queue.reconcile(args.now, args.options))
    break
  default:
    throw new Error(`unknown command ${command}`)
}
queue.close()
