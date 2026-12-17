/**
 * The other process in the multi-process tests: `bun child.ts <command> '<json>'`.
 *
 * - `claim`: waits at the barrier, claims once, prints the result.
 * - `drain`: waits at the barrier, claims and fails jobs until the queue is empty, prints the job
 *   ids it took.
 * - `churn`: claims, writes an attempt's files, then completes or cancels, many times over while
 *   another process reconciles; fails if a file it recorded is gone straight after.
 * - `reconcile`: waits at the barrier (if one is given), reconciles once, prints the report.
 * - `publish`: waits at the barrier (if one is given), publishes `jobId` once, prints the result.
 * - `worker`, `cancel`, `reconcile`, `publish` with `crashAt`: run one step of the pipeline and
 *   SIGKILL themselves at the named point, which is how the crash tests die between two steps.
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WorkspaceItems } from '../../../storage/workspace-items'
import { attemptDir } from '../../contract'
import { publishImportJob } from '../../review/publish'
import { ImportWorker } from '../../worker/loop'
import { REFUSING_RUNNER } from '../../worker/runner'
import { ImportQueue, type ImportStep } from '../store'
import { GIT_SHA, PLENTY_OF_DISK } from './fixtures'
import { cannedRunner } from './runners'

const [command, json] = process.argv.slice(2)
const args = JSON.parse(json ?? '{}') as {
  databasePath: string
  workerId?: string
  /** A directory: the child writes `ready-<pid>` there, then waits for `go` to appear. */
  barrier?: string
  leaseMs?: number
  maxRunning?: number
  crashAt?: ImportStep
  runner?: 'refusing' | 'canned-succeed'
  jobId?: string
  now?: number
  options?: Record<string, number | string>
  rounds?: number
}

const onStep = (step: ImportStep) => {
  if (step === args.crashAt) process.kill(process.pid, 'SIGKILL')
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/** Signals readiness and blocks until the parent opens the barrier, so every child starts at once. */
function barrier() {
  if (!args.barrier) return
  writeFileSync(join(args.barrier, `ready-${process.pid}`), '')
  const deadline = Date.now() + 120_000
  while (!existsSync(join(args.barrier, 'go'))) {
    if (Date.now() > deadline) throw new Error('barrier never opened')
    sleep(1)
  }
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
    barrier()
    const result = queue.claimNext(
      args.workerId ?? `claimer-${process.pid}`,
      args.leaseMs ?? 60_000,
    )
    print(
      result.kind === 'claimed'
        ? { kind: result.kind, jobId: result.lease.jobId, attemptId: result.lease.attemptId }
        : { kind: result.kind },
    )
    break
  }
  case 'drain': {
    barrier()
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
    print({ taken })
    break
  }
  case 'churn': {
    barrier()
    let completed = 0
    let cancelled = 0
    for (let round = 0; round < (args.rounds ?? 30); round++) {
      const claim = queue.claimNext(`churn-${process.pid}`, 60_000, { reserveDisk: false })
      if (claim.kind === 'empty') break
      if (claim.kind !== 'claimed') {
        sleep(2)
        continue
      }
      const { lease } = claim
      const root = attemptDir(queue.root, lease.jobId, lease.attemptId)
      // As the supervisor does: a concurrent sweep may remove an empty `attempts/` in between.
      for (let tries = 1; ; tries++) {
        try {
          for (const sub of ['output', 'scratch', 'logs'])
            mkdirSync(join(root, sub), { recursive: true })
          break
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || tries >= 5) throw error
        }
      }
      writeFileSync(join(root, 'scratch', 'work.bin'), 'scratch')
      sleep(3)
      writeFileSync(join(root, 'output', 'model.glb'), 'model')
      if (round % 3 === 0) {
        queue.cancel(lease.jobId)
        queue.confirmEnded(lease.attemptId)
        cancelled += 1
        continue
      }
      const done = queue.complete(lease, {
        status: 'review_ready',
        route: null,
        reportSha256: null,
        files: [
          { role: 'output', relativePath: 'output/model.glb', bytes: 5, sha256: 'a'.repeat(64) },
        ],
      })
      if (!done.ok) throw new Error(`complete refused: ${done.reason}`)
      sleep(2)
      if (!existsSync(join(root, 'output', 'model.glb')))
        throw new Error(`recorded output of ${lease.jobId} vanished`)
      completed += 1
    }
    print({ completed, cancelled })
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
    barrier()
    print(queue.cancel(args.jobId!))
    break
  case 'publish':
    barrier()
    print(await publishImportJob(queue, new WorkspaceItems(args.databasePath), args.jobId!))
    break
  case 'reconcile':
    barrier()
    print(await queue.reconcile(args.now, args.options))
    break
  default:
    throw new Error(`unknown command ${command}`)
}
queue.close()
