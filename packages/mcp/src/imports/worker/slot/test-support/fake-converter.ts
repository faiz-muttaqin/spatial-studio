/**
 * A stand-in converter for the slot tests: the worker's entrypoint starts it through a test route
 * table, exactly as it would start a real converter. The mode is the only argument. It is never
 * in the image.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { cannedReport, MODEL_BYTES } from '../../../queue/test-support/runners'

const mode = process.argv[2]
const out = process.env.IMPORT_ATTEMPT_ROOT!
const request = JSON.parse(readFileSync(process.env.IMPORT_REQUEST_FILE!, 'utf8'))
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const hold = () => setInterval(() => {}, 1000)

function writeResult(outputs: { path: string; bytes: number; sha256: string }[]) {
  const result = {
    contractVersion: '1.0',
    status: 'succeeded',
    outputs: outputs.map((o) => ({ role: 'master', mediaType: 'model/gltf-binary', ...o })),
    report: cannedReport(request, Object.fromEntries(outputs.map((o) => [o.path, o.sha256]))),
  }
  writeFileSync(join(out, '.result.json.partial'), JSON.stringify(result))
  renameSync(join(out, '.result.json.partial'), join(out, 'result.json'))
}

function succeed() {
  writeFileSync(join(out, 'output', 'model.glb'), MODEL_BYTES)
  writeResult([
    { path: 'model.glb', bytes: Buffer.byteLength(MODEL_BYTES), sha256: sha256(MODEL_BYTES) },
  ])
}

switch (mode) {
  case 'succeed': {
    console.log('converting')
    console.error('a warning')
    writeFileSync(join(out, 'logs', 'adapter.log'), 'adapter log\n')
    writeFileSync(
      join(out, 'logs', 'seen.json'),
      JSON.stringify({
        env: Object.keys(process.env).sort(),
        cwd: process.cwd(),
        input: readdirSync(process.env.IMPORT_INPUT_ROOT!),
        attemptId: request.attemptId,
      }),
    )
    succeed()
    break
  }
  case 'exit-3':
    console.error('it went wrong')
    process.exit(3)
    break
  case 'sleep':
    writeFileSync(join(out, 'logs', 'pid.txt'), String(process.pid))
    hold()
    break
  case 'ignore-term':
    process.on('SIGTERM', () => {})
    writeFileSync(join(out, 'logs', 'pid.txt'), String(process.pid))
    hold()
    break
  case 'big-logs':
    writeFileSync(join(out, 'logs', 'huge.log'), 'x'.repeat(2 * 1024 * 1024))
    succeed()
    break
  case 'many-log-entries':
    for (let i = 0; i < 5000; i++) mkdirSync(join(out, 'logs', `directory-${i}`))
    succeed()
    break
  case 'big-result':
    writeFileSync(join(out, 'result.json'), ' '.repeat(5 * 1024 * 1024))
    break
  case 'big-output':
    writeFileSync(join(out, 'output', 'extra.bin'), Buffer.alloc(2 * 1024 * 1024))
    succeed()
    break
  case 'link-output':
    symlinkSync('/etc/hosts', join(out, 'output', 'model.glb'))
    writeResult([{ path: 'model.glb', bytes: 1, sha256: sha256('x') }])
    break
  case 'jam': {
    // A tree deeper than any path can name (180 levels of 40 characters, past PATH_MAX), built
    // with short paths only: each round moves the whole chain one level down into a new parent.
    // Then directories nobody may enter, and a FIFO.
    const scratch = join(out, 'scratch')
    const level = 'd'.repeat(40)
    mkdirSync(join(scratch, 'chain'))
    writeFileSync(join(scratch, 'chain', 'deep.txt'), 'deep')
    for (let i = 0; i < 180; i++) {
      mkdirSync(join(scratch, 'next'))
      renameSync(join(scratch, 'chain'), join(scratch, 'next', level))
      renameSync(join(scratch, 'next'), join(scratch, 'chain'))
    }
    process.chdir(scratch)
    mkdirSync('locked/inner', { recursive: true })
    writeFileSync('locked/inner/file', 'x')
    chmodSync('locked/inner', 0)
    chmodSync('locked', 0)
    spawnSync('mkfifo', [join(out, 'logs', 'pipe')])
    succeed()
    break
  }
  case 'fifo-log':
    // A FIFO where PID 1 appends worker.log: opening it must not stall PID 1.
    spawnSync('mkfifo', [join(out, 'logs', 'worker.log')])
    hold()
    break
  case 'forge-status': {
    // The converter can read the epoch and boot id; PID 1's own status, written last, wins.
    const epoch = JSON.parse(
      readFileSync(join(process.env.IMPORT_INPUT_ROOT!, '..', 'epoch.json'), 'utf8'),
    ).epoch
    const heartbeat = JSON.parse(readFileSync(join(out, 'heartbeat.json'), 'utf8'))
    writeFileSync(
      join(out, 'status.json'),
      JSON.stringify({
        protocol: 1,
        epoch,
        bootId: heartbeat.bootId,
        attemptId: request.attemptId,
        outcome: 'exited',
        code: 0,
        signal: null,
        startedAt: 0,
        endedAt: 1,
        peakMemoryBytes: null,
        cpuTimeMs: null,
        leftAfterSweep: 0,
      }),
    )
    succeed()
    process.exit(5)
    break
  }
  case 'group-child': {
    // A child in the converter's own process group that would outlive it.
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    })
    writeFileSync(join(out, 'logs', 'child.txt'), String(child.pid))
    succeed()
    process.exit(0)
    break
  }
  default:
    throw new Error(`unknown mode ${mode}`)
}
