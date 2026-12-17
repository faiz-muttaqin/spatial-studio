// Fixture for shell-command.yml: `opengrep test scripts/triage/opengrep` checks each annotation.
import { exec, execFile, execSync, spawn } from 'node:child_process'

export function fixture(name: string, args: string[]) {
  // ruleid: shell-command-built-at-run-time
  exec(`convert ${name} out.glb`)
  // ruleid: shell-command-built-at-run-time
  execSync(args.join(' '))
  // ruleid: shell-command-built-at-run-time
  spawn(name, args, { shell: true })
  // ruleid: shell-command-built-at-run-time
  spawn('convert', [name], { shell: true })
  // ruleid: shell-command-built-at-run-time
  spawn('sh', ['-c', `ls ${name}`])
  // ruleid: shell-command-built-at-run-time
  Bun.spawn(['bash', '-c', name])

  // ok: shell-command-built-at-run-time
  exec('git status')
  // ok: shell-command-built-at-run-time
  spawn(name, args, { stdio: 'ignore' })
  // ok: shell-command-built-at-run-time
  spawn(name, args, { shell: false })
  // ok: shell-command-built-at-run-time
  execFile(name, args, () => {})
  // ok: shell-command-built-at-run-time
  spawn('sh', ['-c', 'echo fixed'])
  // ok: shell-command-built-at-run-time
  Bun.spawn(['convert', name, 'out.glb'])
  // ok: shell-command-built-at-run-time
  ;/^a(b)$/.exec(name)
}
