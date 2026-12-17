/**
 * A stand-in converter for the cancellation and wall-time tests: it starts a child in its own
 * process group, records both pids in `scratch/pids.json`, and then never exits on its own.
 */
import { spawn } from 'node:child_process'
import { renameSync, writeFileSync } from 'node:fs'

const attemptRoot = process.argv[2]!
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
writeFileSync(
  `${attemptRoot}/scratch/pids.partial`,
  JSON.stringify({ parent: process.pid, child: child.pid }),
)
renameSync(`${attemptRoot}/scratch/pids.partial`, `${attemptRoot}/scratch/pids.json`)
setInterval(() => {}, 1000)
