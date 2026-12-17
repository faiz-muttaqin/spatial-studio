#!/usr/bin/env bun
/**
 * Run locally, in parallel, and stop at the first failure, what a pull request's CI runs.
 *
 *   bun run verify                the jobs a pull request from this branch would run
 *   bun run verify --full         also the skills check, the packed CLI smoke and the live viewer
 *                                 check, whether or not CI's path filters would run them
 *   bun run verify --keep-going   run every lane to the end instead of stopping at the first failure
 *
 * What it mirrors: the jobs of .github/workflows/ci.yml (static, test, build and smoke, the packed
 * CLI smoke and the packed live viewer) plus the MCP Node smoke from mcp-ci.yml. It does not
 * mirror android.yml, docker.yml or mcp-registry.yml. The skills, viewer-live and CLI lanes run
 * only when CI's path filters would run them. CI tests the merge of the branch into main and this
 * measures against `origin/main`, so run `git fetch origin main` first; the script warns when the
 * branch is behind it, and when the tree has uncommitted changes (CI only sees what is pushed).
 *
 * Every lane runs with CI=true, as GitHub Actions sets it. A local `.env.local` is still loaded by
 * the apps, and CI has none, so code that reads one can pass here and fail there.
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
 * - when CI would run them, on their own: the live viewer fixture, then the packed CLI smoke. The
 *   fixture starts with `turbo build` of core, viewer and nodes, which can restore their `dist`
 *   while the lanes above read it, so it waits for all of them (and for the quick lanes, so that
 *   no other lane's failure stops it half way). The CLI smoke rebuilds the editor in portable
 *   mode, so nothing may read that build while it runs.
 *
 * A lane CI would run but this machine cannot (no Chrome, no Node, npm older than 10) is reported
 * at the end; the exit code is still 0 when everything that could run passed.
 *
 * Each lane logs to its own file; a failing lane prints its tail and the path. A full pass deletes
 * the log directory, any other outcome keeps it.
 *
 * Every command runs in its own process group. A failure, an error in this script, SIGINT,
 * SIGTERM and SIGHUP stop every group (SIGTERM, then SIGKILL after 5 s), and a last synchronous
 * pass runs when the process exits. One gap: the viewer fixture starts its Vite server in a group
 * of its own and removes it, and its `/tmp/pascal-viewer-live-*` directory, in its own `finally`.
 * Ctrl-C during viewer-live stops the fixture before that runs, so the Vite server and the
 * directory can be left behind.
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import {
  createWriteStream,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { constants, homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Glob } from 'bun'

const root = join(import.meta.dir, '..')
const warnings: string[] = []

function die(message: string): never {
  console.error(`verify: ${message}`)
  process.exit(2)
}

const validFlags = ['--full', '--keep-going']
const argv = process.argv.slice(2)
const unknownFlags = argv.filter((a) => !validFlags.includes(a))
if (unknownFlags.length > 0)
  die(`unknown option ${unknownFlags.join(', ')}; the valid options are ${validFlags.join(', ')}`)
const full = argv.includes('--full')
const keepGoing = argv.includes('--keep-going')

// The pull request's paths, as `dorny/paths-filter` sees them: everything changed since the
// merge base with main, plus uncommitted and untracked files. NUL-separated, so no path is quoted
// or split.
function changedFiles(): string[] {
  const git = (...a: string[]) =>
    execFileSync('git', a, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const nul = (out: string) => out.split('\0').filter(Boolean)
  const remedy = 'run `git fetch origin main`, or use --full'
  let base: string
  try {
    git('rev-parse', '--verify', '--quiet', 'origin/main^{commit}')
  } catch {
    if (!full) die(`origin/main was not found, so the changed files are unknown: ${remedy}`)
    warnings.push('origin/main was not found: run `git fetch origin main`')
    return []
  }
  try {
    base = git('merge-base', 'HEAD', 'origin/main').trim()
  } catch {
    if (!full)
      die(
        `HEAD and origin/main have no merge base (a shallow clone?), so the diff is unknown: ${remedy}`,
      )
    warnings.push('HEAD and origin/main have no merge base')
    return []
  }
  const behind = Number.parseInt(git('rev-list', '--count', 'HEAD..origin/main').trim(), 10)
  if (behind > 0)
    warnings.push(
      `this branch is ${behind} commit(s) behind origin/main; CI tests the merge result, so merge origin/main first (after \`git fetch origin main\`)`,
    )
  if (nul(git('status', '--porcelain', '-z')).length > 0)
    warnings.push(
      'the tree has uncommitted changes: verify runs them, but CI only sees what is pushed',
    )
  const tracked = git('diff', '--name-only', '-z', base)
  const untracked = git('ls-files', '--others', '--exclude-standard', '-z')
  return [...new Set([...nul(tracked), ...nul(untracked)])]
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
    const node = execFileSync('sh', ['-c', 'command -v node'], { encoding: 'utf8' }).trim()
    return node ? dirname(node) : ''
  } catch {
    return ''
  }
})()
const nodeNpmMajor = (() => {
  if (!nodeBin) return Number.NaN
  try {
    return Number.parseInt(
      execFileSync(join(nodeBin, 'npm'), ['--version'], { encoding: 'utf8' }).trim(),
      10,
    )
  } catch {
    return Number.NaN
  }
})()

const npmPath: Record<string, string> = nodeBin
  ? { PATH: `${nodeBin}:${process.env.PATH ?? ''}` }
  : {}
const nodeProblem = !nodeBin
  ? 'no node on PATH'
  : !(nodeNpmMajor >= 10)
    ? `the active node's npm is ${Number.isNaN(nodeNpmMajor) ? 'missing or unreadable' : nodeNpmMajor}; npm 10+ (Node 22) is needed, as in CI`
    : undefined

// `bun run test` is the Turbo tests and then these root-level test files.
const testScript: unknown = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts
  ?.test
if (typeof testScript !== 'string')
  die('package.json has no `test` script; scripts/verify-pr.ts reads the root-level tests from it')
// `bun test <path>` treats each path as a filter, so a staged copy of the editor (the CLI smoke
// leaves one under packages/cli/build/runtime) would run too; `./` makes each an exact file.
const rootTests = testScript
  .split('&&')
  .slice(1)
  .join('&&')
  .trim()
  .replace(/(^|\s)(?!\.\/)([\w./-]+\.test\.tsx?)(?=\s|$)/g, '$1./$2')
// Root tasks the Turbo step names besides `test` (e.g. `//#test:i18n-scripts`) run in the same graph.
const rootTurboTasks = (testScript.split('&&')[0] ?? '')
  .split(/\s+/)
  .filter((token) => token.startsWith('//#'))
if (!rootTests)
  die(
    'the `test` script in package.json no longer has root-level tests after its Turbo step ' +
      '("turbo run test && bun test ..."); it changed shape, so update scripts/verify-pr.ts',
  )

type Step = {
  cmd: string
  cwd?: string
  env?: Record<string, string>
  /** When only tests failed, and by timing out, run them alone before calling it a failure. */
  retryTestTimeouts?: boolean
  /** A command (not a Turbo graph) whose only failures are timeouts gets one more run. */
  retryTimeoutsOnce?: boolean
}
/** Why a lane is not run: CI would not run it either, or CI would but this machine cannot. */
type Skip = { why: string; ciWouldRun: boolean }
type Lane = { name: string; steps: Step[]; after: string[]; skip?: Skip }

const notInPr = (why: string): Skip => ({ why, ciWouldRun: false })
const unavailable = (why: string): Skip => ({ why, ciWouldRun: true })

// What the CLI smoke job sets for its step, so for all four commands.
const cliEnv = { PASCAL_PORTABLE_BUILD: '1', NODE_OPTIONS: '--max-old-space-size=5120' }

const lanes: Lane[] = [
  { name: 'install', steps: [{ cmd: 'bun install --frozen-lockfile' }], after: [] },
  { name: 'lint', steps: [{ cmd: 'bun run check' }], after: ['install'] },
  { name: 'i18n', steps: [{ cmd: 'bun run i18n:check' }], after: ['install'] },
  {
    name: 'skills',
    steps: [{ cmd: 'bun run skills:validate' }],
    after: ['install'],
    skip: changed('skills') ? undefined : notInPr('no skill or plugin files changed'),
  },
  { name: 'root-tests', steps: [{ cmd: rootTests, retryTimeoutsOnce: true }], after: ['install'] },
  {
    name: 'build+test',
    // Half the cores: some tests time a child process (the viewer's wall-drain test spawns a
    // compile with a 10 s limit) and miss it when every core is busy, as CI's runners never are.
    steps: [
      {
        cmd: `bunx turbo run build test ${rootTurboTasks.map((t) => `${t} `).join('')}--concurrency=50% --output-logs=errors-only`,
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
    // Its fixture runs `turbo build` of core, viewer and nodes first, which can restore their
    // `dist` under the lanes that read it. The quick lanes are listed so that none of them can
    // fail, and stop everything, while the fixture's Vite server and temp directory exist.
    after: [
      'types',
      'render-bundle',
      'editor-smoke',
      'mcp-node-smoke',
      'lint',
      'i18n',
      'skills',
      'root-tests',
    ],
    skip: !changed('viewer')
      ? notInPr('no viewer, core or nodes files changed')
      : !hasBrowser
        ? unavailable(
            'no Chrome found: install Google Chrome or run `bunx playwright-core install chromium`',
          )
        : nodeProblem
          ? unavailable(nodeProblem)
          : undefined,
  },
  {
    name: 'cli-smoke',
    steps: [
      { cmd: 'bun run build --filter editor', env: cliEnv },
      { cmd: 'bun run build', cwd: 'packages/cli', env: cliEnv },
      { cmd: 'bun run stage-runtime', cwd: 'packages/cli', env: cliEnv },
      { cmd: 'bun run smoke-runtime', cwd: 'packages/cli', env: { ...cliEnv, ...npmPath } },
    ],
    // The portable rebuild replaces the editor build the other lanes read.
    after: ['types', 'render-bundle', 'editor-smoke', 'mcp-node-smoke', 'viewer-live'],
    skip: !changed('packaging')
      ? notInPr('nothing that decides how the runtime is packed changed')
      : nodeProblem
        ? unavailable(nodeProblem)
        : undefined,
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
const t0 = Date.now()
const secs = (ms: number) => `${Math.round(ms / 1000)}s`
let failed = false
let interrupted: { signal: string; code: number } | undefined

// What GitHub Actions sets for every step of a job.
const laneEnv = { ...process.env, FORCE_COLOR: '0', CI: 'true' }

// The process groups (their leaders' pids) of commands that may still have members. A command
// that has exited can leave a grandchild behind, so a group stays here until it is gone.
const groups = new Set<number>()
const signalled = new Set<number>()
const KILL_AFTER_MS = 5000
let killTimer: ReturnType<typeof setTimeout> | undefined
let stopping = false

const groupAlive = (pid: number) => {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function signalGroups(signal: 'SIGTERM' | 'SIGKILL') {
  for (const pid of groups) {
    if (signal === 'SIGTERM' && signalled.has(pid)) continue
    try {
      process.kill(-pid, signal)
      signalled.add(pid)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') groups.delete(pid)
    }
  }
}

async function groupsGone(timeoutMs: number) {
  const deadline = Date.now() + timeoutMs
  while (true) {
    for (const pid of groups) if (!groupAlive(pid)) groups.delete(pid)
    if (groups.size === 0 || Date.now() >= deadline) return groups.size === 0
    await Bun.sleep(100)
  }
}

// The one way to stop: every lane that is running, with or without a live child at this moment
// (it can be between two commands), is marked stopped so that it starts nothing more; then each
// group gets SIGTERM, and SIGKILL if it is still alive after KILL_AFTER_MS.
function stopAll() {
  stopping = true
  for (const lane of lanes) if (state.get(lane.name) === 'running') state.set(lane.name, 'stopped')
  signalGroups('SIGTERM')
  killTimer ??= setTimeout(() => signalGroups('SIGKILL'), KILL_AFTER_MS)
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

// A timeout under load is a failure whose every `(fail)` line is followed by bun's "this test
// timed out after <n>ms". Turbo prefixes each line with `<pkg>:test: `, so neither is anchored.
function onlyTimeouts(output: string): boolean {
  const lines = output.split('\n')
  const fails = lines.filter((l) => /\(fail\)/.test(l)).length
  const timeouts = lines.filter((l) => /this test timed out after \d+ms/.test(l)).length
  return fails > 0 && fails === timeouts
}

async function runLane(lane: Lane): Promise<void> {
  const logPath = join(logDir, `${lane.name}.log`)
  const log = createWriteStream(logPath)
  log.on('error', (error) => console.error(`verify: cannot write ${logPath}: ${error.message}`))
  const flushed = () => new Promise<void>((resolve) => log.write('', () => resolve()))
  const stopped = () => state.get(lane.name) === 'stopped'
  state.set(lane.name, 'running')
  started.set(lane.name, Date.now())
  console.log(`▶ ${lane.name}`)

  const exec = (step: Step) =>
    new Promise<number>((resolve) => {
      // Fail-fast can land between two commands of a lane, or while it flushes its log before a
      // retry: nothing may start after it.
      if (stopped()) {
        resolve(128 + constants.signals.SIGTERM)
        return
      }
      log.write(`$ ${step.cmd}${step.cwd ? `   (in ${step.cwd})` : ''}\n`)
      const child: ChildProcess = spawn(step.cmd, {
        cwd: join(root, step.cwd ?? ''),
        env: { ...laneEnv, ...step.env },
        shell: true,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      if (child.pid) groups.add(child.pid)
      child.stdout?.pipe(log, { end: false })
      child.stderr?.pipe(log, { end: false })

      let settled = false
      let grace: ReturnType<typeof setTimeout> | undefined
      const finish = (code: number) => {
        if (settled) return
        settled = true
        clearTimeout(grace)
        child.stdout?.unpipe(log)
        child.stderr?.unpipe(log)
        child.stdout?.destroy()
        child.stderr?.destroy()
        if (child.pid && !groupAlive(child.pid)) groups.delete(child.pid)
        resolve(code)
      }
      const exitCode = (code: number | null, signal: NodeJS.Signals | null) =>
        code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1)

      // A command that cannot start (no such directory, no shell) is a failed step, not a crash.
      child.on('error', (error) => {
        log.write(`\nverify: could not run '${step.cmd}': ${error.message}\n`)
        console.log(`! ${lane.name}: could not run '${step.cmd}': ${error.message}`)
        finish(127)
      })
      // `close` waits for the pipes, and a grandchild in another group can hold them open long
      // after the command is gone. A stopped lane resolves on `exit`; any other lane gives the
      // pipes a moment to drain, then does the same.
      child.on('exit', (code, signal) => {
        if (stopped()) finish(exitCode(code, signal))
        else grace = setTimeout(() => finish(exitCode(code, signal)), 2000)
      })
      child.on('close', (code, signal) => finish(exitCode(code, signal)))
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
      if (!packages || !onlyTimeouts(output)) break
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
    if (code !== 0 && step.retryTimeoutsOnce && !stopped()) {
      await flushed()
      const text = readFileSync(logPath, 'utf8')
      if (onlyTimeouts(text.slice(text.lastIndexOf(`$ ${step.cmd}`)))) {
        // The rerun still shares the machine, so it gets a longer per-test limit; CI keeps the 5 s.
        console.log(
          `↻ ${lane.name}: only timeouts under local load; running once more, 30 s per test`,
        )
        code = await exec({ ...step, cmd: `${step.cmd} --timeout 30000` })
        if (code === 0)
          warnings.push(`${lane.name}: timed out under load and passed with a 30 s per-test limit`)
      }
    }
    if (stopped()) {
      log.end()
      return
    }
    if (code !== 0) {
      state.set(lane.name, 'failed')
      took.set(lane.name, Date.now() - started.get(lane.name)!)
      failed = true
      if (!keepGoing) stopAll()
      await flushed()
      log.end()
      const tail = readFileSync(logPath, 'utf8').trimEnd().split('\n').slice(-40)
      console.log(
        `\n✗ ${lane.name} failed at '${step.cmd}' (exit ${code}, ${secs(took.get(lane.name)!)})`,
      )
      console.log(tail.map((l) => `  │ ${l}`).join('\n'))
      console.log(`  full log: ${logPath}\n`)
      return
    }
  }
  state.set(lane.name, 'passed')
  took.set(lane.name, Date.now() - started.get(lane.name)!)
  console.log(`✓ ${lane.name} (${secs(took.get(lane.name)!)})`)
  log.end()
}

async function main(): Promise<number> {
  try {
    console.log(
      `verify: ${full ? 'every lane (--full)' : `${files.length} changed file(s) against origin/main`}${keepGoing ? ', --keep-going' : ''}; logs in ${logDir}`,
    )
    for (const warning of warnings) console.log(`! ${warning}`)
    for (const lane of lanes) {
      if (lane.skip) {
        state.set(lane.name, 'skipped')
        console.log(
          lane.skip.ciWouldRun
            ? `! ${lane.name} cannot run here, though CI would run it: ${lane.skip.why}`
            : `· ${lane.name} skipped, CI would not run it: ${lane.skip.why}`,
        )
      }
    }
    const pending = new Set<Promise<void>>()
    const ready = (lane: Lane) =>
      state.get(lane.name) === 'waiting' &&
      lane.after.every((dep) => state.get(dep) === 'passed' || state.get(dep) === 'skipped')
    while (true) {
      if (!stopping && !(failed && !keepGoing)) {
        for (const lane of lanes.filter(ready)) {
          const p: Promise<void> = runLane(lane).finally(() => pending.delete(p))
          pending.add(p)
        }
      }
      if (pending.size === 0) break
      await Promise.race(pending)
    }
  } catch (error) {
    failed = true
    console.error(`\nverify: error in the script: ${error instanceof Error ? error.stack : error}`)
  } finally {
    // Whatever ended the loop, nothing may outlive it: stop what is left and wait for it.
    stopAll()
    await groupsGone(KILL_AFTER_MS + 1000)
  }
  for (const lane of lanes) if (state.get(lane.name) === 'waiting') state.set(lane.name, 'stopped')

  const outcome = interrupted ? `INTERRUPTED (${interrupted.signal})` : failed ? 'FAILED' : 'passed'
  console.log(`\nverify ${outcome} in ${secs(Date.now() - t0)}`)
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

  const passed = !failed && !interrupted
  if (passed) rmSync(logDir, { recursive: true, force: true })
  else console.log(`  logs kept in ${logDir}`)

  const missing = lanes.filter((l) => l.skip?.ciWouldRun)
  if (missing.length > 0) {
    const names = missing.map((l) => l.name).join(', ')
    console.log(
      passed
        ? `\nverify passed, but ${missing.length} lane(s) that CI would run could not run here: ${names}`
        : `\n${missing.length} lane(s) that CI would run could not run here either: ${names}`,
    )
    for (const lane of missing) console.log(`  ${lane.name}: ${lane.skip!.why}`)
  }
  return interrupted?.code ?? (failed ? 1 : 0)
}

// A last, synchronous pass for any way out of the process: it cannot wait, so it does not ask.
process.on('exit', () => signalGroups('SIGKILL'))
for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['SIGHUP', 129],
] as const) {
  process.on(signal, () => {
    if (interrupted) {
      // A second signal: stop waiting for whatever is slow to die.
      signalGroups('SIGKILL')
      process.exit(code)
    }
    interrupted = { signal, code }
    console.log(`\nverify: ${signal} received, stopping every lane`)
    stopAll()
  })
}
for (const event of ['uncaughtException', 'unhandledRejection'] as const) {
  process.on(event, (error) => {
    console.error(`verify: ${event}: ${error instanceof Error ? error.stack : error}`)
    process.exit(1)
  })
}

process.exit(await main())
