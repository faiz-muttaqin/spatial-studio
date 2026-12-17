#!/usr/bin/env bun
/**
 * Run what the PR pipeline (.github/workflows/ci.yml) runs, locally, in parallel, and stop at the
 * first failure.
 *
 *   bun run verify            the jobs a pull request from this branch would run
 *   bun run verify --full     also the packed CLI smoke and the live viewer check, changed or not
 *   bun run verify --keep-going   run every lane to the end instead of stopping at the first failure
 *
 * Lanes and their order:
 * - install first (`bun install --frozen-lockfile`), as every CI job does;
 * - then side by side: Biome, localization, skills (when CI would validate them), the root-level
 *   tests of `bun run test`, and one Turbo graph of build and test. Test depends on `^build`, so
 *   a separate Turbo run would build the same packages at once and race on their `dist`;
 * - after that graph, side by side: check-types with `--only` (CI runs it on its own machine; in
 *   the same graph a Next app's `next typegen` and `next build` write its `.next/types` at once,
 *   and without `--only` Turbo would restore the builds' outputs under the lanes reading them),
 *   the render-bundle check, the production editor smoke and the MCP Node smoke;
 * - when CI would run them: the live viewer fixture and, last, the packed CLI smoke (it rebuilds
 *   the editor in portable mode, so nothing may read that build while it runs).
 *
 * Each lane logs to its own file; a failing lane prints its tail and the path.
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { createWriteStream, existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Glob } from 'bun'

const root = join(import.meta.dir, '..')
const args = new Set(process.argv.slice(2))
const full = args.has('--full')
const keepGoing = args.has('--keep-going')

// The pull request's paths, as `dorny/paths-filter` sees them: everything changed since the
// merge base with main, plus uncommitted and untracked files.
function changedFiles(): string[] {
  const git = (...a: string[]) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim()
  let base = ''
  try {
    base = git('merge-base', 'HEAD', 'origin/main')
  } catch {
    return []
  }
  const tracked = git('diff', '--name-only', base)
  const untracked = git('ls-files', '--others', '--exclude-standard')
  return [...new Set(`${tracked}\n${untracked}`.split('\n').filter(Boolean))]
}

// Mirrors the `changes` job's filters in ci.yml (predicate-quantifier: every).
const matchesAny = (file: string, patterns: string[]) =>
  patterns.some((p) => new Glob(p).match(file))
const filters = {
  packaging: (f: string) =>
    matchesAny(f, [
      'packages/cli/**',
      'apps/editor/next.config.ts',
      'apps/editor/package.json',
      'bun.lock',
      'turbo.json',
      '.github/workflows/ci.yml',
    ]) && !f.endsWith('.md'),
  viewer: (f: string) =>
    matchesAny(f, [
      'packages/core/**',
      'packages/viewer/**',
      'packages/nodes/**',
      'fixtures/viewer-live/**',
      'scripts/check-viewer-live-fixture.ts',
      'package.json',
      'bun.lock',
      '.github/workflows/ci.yml',
    ]),
  skills: (f: string) =>
    matchesAny(f, [
      'skills/**',
      '.agents/**',
      'plugin-evals/**',
      '.claude-plugin/**',
      '.codex-plugin/**',
      '.cursor-plugin/**',
      'plugin.json',
      'mcp.json',
      'gemini-extension.json',
      'assets/pascal-mark*.svg',
      'README.md',
      'package.json',
      'scripts/validate-skills.ts',
      'scripts/path-containment*.ts',
      'scripts/*-policy*.ts',
      '.github/workflows/ci.yml',
    ]),
}

const files = changedFiles()
const changed = (key: keyof typeof filters) => full || files.some(filters[key])

// The viewer fixture launches system Chrome, else Playwright's own Chromium.
const systemChrome =
  process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : '/usr/bin/google-chrome'
const playwrightCache =
  process.platform === 'darwin'
    ? join(homedir(), 'Library/Caches/ms-playwright')
    : join(homedir(), '.cache/ms-playwright')
const hasBrowser =
  Boolean(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE) ||
  existsSync(systemChrome) ||
  (existsSync(playwrightCache) &&
    readdirSync(playwrightCache).some((d) => d.startsWith('chromium')))

// The viewer fixture and the CLI smoke install packed packages with npm, as CI does with the npm
// that ships with its Node 22 (npm 10 or later). A shell can resolve `npm` from another Node
// install, and npm 8 fails those installs, so both lanes use the npm beside the active node.
const nodeBin = (() => {
  try {
    return dirname(execFileSync('sh', ['-c', 'command -v node'], { encoding: 'utf8' }).trim())
  } catch {
    return ''
  }
})()
const nodeNpmMajor = (() => {
  try {
    return Number.parseInt(
      execFileSync(join(nodeBin, 'npm'), ['--version'], { encoding: 'utf8' }).trim(),
      10,
    )
  } catch {
    return 0
  }
})()

const npmPath = { PATH: `${nodeBin}:${process.env.PATH ?? ''}` }
const npmProblem =
  nodeNpmMajor < 10
    ? `the active node's npm is ${nodeNpmMajor || 'missing'}; npm 10+ (Node 22) is needed, as in CI`
    : undefined

// `bun run test` is the Turbo tests and then these root-level test files.
const testScript: string = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts.test
// `bun test <path>` treats each path as a filter, so a staged copy of the editor (the CLI smoke
// leaves one under packages/cli/build/runtime) would run too; `./` makes each an exact file.
const rootTests = testScript
  .split('&&')
  .slice(1)
  .join('&&')
  .trim()
  .replace(/(^|\s)(?!\.\/)([\w./-]+\.test\.tsx?)(?=\s|$)/g, '$1./$2')

type Step = {
  cmd: string
  cwd?: string
  env?: Record<string, string>
  /** When only tests failed, and by timing out, run them alone before calling it a failure. */
  retryTestTimeouts?: boolean
}
type Lane = { name: string; steps: Step[]; after: string[]; skip?: string }

const lanes: Lane[] = [
  { name: 'install', steps: [{ cmd: 'bun install --frozen-lockfile' }], after: [] },
  { name: 'lint', steps: [{ cmd: 'bun run check' }], after: ['install'] },
  { name: 'i18n', steps: [{ cmd: 'bun run i18n:check' }], after: ['install'] },
  {
    name: 'skills',
    steps: [{ cmd: 'bun run skills:validate' }],
    after: ['install'],
    skip: changed('skills') ? undefined : 'no skill or plugin files changed',
  },
  { name: 'root-tests', steps: [{ cmd: rootTests }], after: ['install'] },
  {
    name: 'build+test',
    // Half the cores: some tests time a child process (the viewer's wall-drain test spawns a
    // compile with a 10 s limit) and miss it when every core is busy, as CI's runners never are.
    steps: [
      {
        cmd: 'bunx turbo run build test --concurrency=50% --output-logs=errors-only',
        retryTestTimeouts: true,
      },
    ],
    after: ['install'],
  },
  {
    name: 'types',
    steps: [{ cmd: 'bunx turbo run check-types --only --output-logs=errors-only' }],
    after: ['build+test'],
  },
  {
    name: 'render-bundle',
    steps: [{ cmd: 'bun run check:render-bundle' }],
    after: ['build+test'],
  },
  {
    name: 'editor-smoke',
    steps: [{ cmd: 'bun run smoke', cwd: 'apps/editor' }],
    after: ['build+test'],
  },
  {
    name: 'mcp-node-smoke',
    steps: [{ cmd: 'bun run smoke:node', cwd: 'packages/mcp' }],
    after: ['build+test'],
  },
  {
    name: 'viewer-live',
    steps: [{ cmd: 'bun run check:viewer-live', env: npmPath }],
    after: ['build+test'],
    skip: !changed('viewer')
      ? 'no viewer, core or nodes files changed'
      : !hasBrowser
        ? 'no Chrome found: install Google Chrome or run `bunx playwright-core install chromium`'
        : npmProblem,
  },
  {
    name: 'cli-smoke',
    steps: [
      {
        cmd: 'bun run build --filter editor',
        env: { PASCAL_PORTABLE_BUILD: '1', NODE_OPTIONS: '--max-old-space-size=5120' },
      },
      { cmd: 'bun run build', cwd: 'packages/cli' },
      { cmd: 'bun run stage-runtime', cwd: 'packages/cli' },
      { cmd: 'bun run smoke-runtime', cwd: 'packages/cli', env: npmPath },
    ],
    // The portable rebuild replaces the editor build the other lanes read.
    after: ['types', 'render-bundle', 'editor-smoke', 'mcp-node-smoke', 'viewer-live'],
    skip: !changed('packaging')
      ? 'nothing that decides how the runtime is packed changed'
      : npmProblem,
  },
]

// A lane waiting on a name that is not a lane would never start and never say why.
const laneNames = new Set(lanes.map((l) => l.name))
for (const lane of lanes)
  for (const dep of lane.after)
    if (!laneNames.has(dep)) throw new Error(`lane ${lane.name} waits on unknown lane ${dep}`)

const logDir = mkdtempSync(join(tmpdir(), 'spatial-studio-verify-'))
type State = 'waiting' | 'running' | 'passed' | 'failed' | 'skipped' | 'stopped'
const state = new Map<string, State>(lanes.map((l) => [l.name, 'waiting']))
const started = new Map<string, number>()
const took = new Map<string, number>()
const running = new Map<string, ChildProcess>()
const t0 = Date.now()
const secs = (ms: number) => `${Math.round(ms / 1000)}s`
let failed = false
const warnings: string[] = []

function stopAll() {
  for (const [name, child] of running) {
    state.set(name, 'stopped')
    try {
      // Each lane runs in its own process group, so its whole tree goes.
      if (child.pid) process.kill(-child.pid, 'SIGTERM')
    } catch {}
  }
}

// Turbo's summary names the tasks that failed ("Failed:    @pascal-app/editor#test"). Only when
// every one is a test task can a timeout under local load be told apart by running it alone.
function failedTestPackages(output: string): string[] | null {
  const tasks = [...output.matchAll(/^Failed:\s+(.+)$/gm)].flatMap((m) =>
    m[1]!.split(/[,\s]+/).filter(Boolean),
  )
  if (tasks.length === 0 || !tasks.every((task) => task.endsWith('#test'))) return null
  return [...new Set(tasks.map((task) => task.slice(0, -'#test'.length)))]
}

async function runLane(lane: Lane): Promise<void> {
  const logPath = join(logDir, `${lane.name}.log`)
  const log = createWriteStream(logPath)
  const flushed = () => new Promise<void>((resolve) => log.write('', () => resolve()))
  const stopped = () => state.get(lane.name) === 'stopped'
  state.set(lane.name, 'running')
  started.set(lane.name, Date.now())
  console.log(`▶ ${lane.name}`)

  const exec = (step: Step) =>
    new Promise<number>((resolve) => {
      log.write(`$ ${step.cmd}${step.cwd ? `   (in ${step.cwd})` : ''}\n`)
      const child = spawn(step.cmd, {
        cwd: join(root, step.cwd ?? ''),
        env: { ...process.env, FORCE_COLOR: '0', ...step.env },
        shell: true,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      running.set(lane.name, child)
      child.stdout?.pipe(log, { end: false })
      child.stderr?.pipe(log, { end: false })
      child.on('close', (code) => {
        running.delete(lane.name)
        resolve(code ?? 1)
      })
    })

  for (const step of lane.steps) {
    let code = await exec(step)
    for (
      let attempt = 1;
      code !== 0 && step.retryTestTimeouts && attempt <= 2 && !stopped();
      attempt++
    ) {
      await flushed()
      const text = readFileSync(logPath, 'utf8')
      const output = text.slice(text.lastIndexOf(`$ ${step.cmd}`))
      const packages = failedTestPackages(output)
      if (!packages || !/timed out after \d+ms/.test(output)) break
      console.log(
        `↻ ${lane.name}: ${packages.join(', ')} timed out under local load; running alone`,
      )
      let alone = 0
      for (const pkg of packages) {
        alone = await exec({
          cmd: `bunx turbo run test --only --filter=${pkg} --output-logs=errors-only`,
        })
        if (alone !== 0 || stopped()) break
      }
      if (alone !== 0 || stopped()) {
        code = alone || code
        break
      }
      warnings.push(`${lane.name}: ${packages.join(', ')} timed out under load and passed alone`)
      code = await exec(step)
    }
    if (stopped()) {
      log.end()
      return
    }
    if (code !== 0) {
      state.set(lane.name, 'failed')
      took.set(lane.name, Date.now() - started.get(lane.name)!)
      await flushed()
      log.end()
      const tail = readFileSync(logPath, 'utf8').trimEnd().split('\n').slice(-40)
      console.log(
        `\n✗ ${lane.name} failed at '${step.cmd}' (exit ${code}, ${secs(took.get(lane.name)!)})`,
      )
      console.log(tail.map((l) => `  │ ${l}`).join('\n'))
      console.log(`  full log: ${logPath}\n`)
      failed = true
      if (!keepGoing) stopAll()
      return
    }
  }
  state.set(lane.name, 'passed')
  took.set(lane.name, Date.now() - started.get(lane.name)!)
  console.log(`✓ ${lane.name} (${secs(took.get(lane.name)!)})`)
  log.end()
}

async function main() {
  console.log(
    `verify: ${files.length} changed file(s) against main${full ? ', --full' : ''}${keepGoing ? ', --keep-going' : ''}; logs in ${logDir}`,
  )
  for (const lane of lanes) {
    if (lane.skip) {
      state.set(lane.name, 'skipped')
      console.log(`· ${lane.name} skipped: ${lane.skip}`)
    }
  }
  const pending = new Set<Promise<void>>()
  const ready = (lane: Lane) =>
    state.get(lane.name) === 'waiting' &&
    lane.after.every((dep) => state.get(dep) === 'passed' || state.get(dep) === 'skipped')
  while (true) {
    if (!(failed && !keepGoing)) {
      for (const lane of lanes.filter(ready)) {
        const p = runLane(lane).finally(() => pending.delete(p))
        pending.add(p)
      }
    }
    if (pending.size === 0) break
    await Promise.race(pending)
  }
  for (const lane of lanes) if (state.get(lane.name) === 'waiting') state.set(lane.name, 'stopped')

  console.log(`\nverify ${failed ? 'FAILED' : 'passed'} in ${secs(Date.now() - t0)}`)
  for (const lane of lanes) {
    const s = state.get(lane.name)!
    const mark = {
      passed: '✓',
      failed: '✗',
      skipped: '·',
      stopped: '■',
      waiting: '?',
      running: '?',
    }[s]
    console.log(
      `  ${mark} ${lane.name.padEnd(18)} ${s}${took.has(lane.name) ? ` (${secs(took.get(lane.name)!)})` : ''}`,
    )
  }
  for (const warning of warnings) console.log(`  ! ${warning}`)
  process.exit(failed ? 1 : 0)
}

process.on('SIGINT', () => {
  stopAll()
  process.exit(130)
})

await main()
