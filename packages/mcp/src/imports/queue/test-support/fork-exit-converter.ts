/**
 * A stand-in converter that starts a child in its own process group, records both pids in
 * `scratch/pids.json`, and exits 0 at once, leaving the child running.
 */
import { spawn } from 'node:child_process'
import { renameSync, writeFileSync } from 'node:fs'

const attemptRoot = process.argv[2]!
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
child.unref()
writeFileSync(
  `${attemptRoot}/scratch/pids.partial`,
  JSON.stringify({ parent: process.pid, child: child.pid }),
)
renameSync(`${attemptRoot}/scratch/pids.partial`, `${attemptRoot}/scratch/pids.json`)
process.exit(0)
