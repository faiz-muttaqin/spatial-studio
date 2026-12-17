#!/usr/bin/env bun
/**
 * Advisory pre-review triage: run the static scanners this machine has and list only what they
 * report on the lines the branch changed, so a reviewer reads a short list before a large diff.
 *
 *   bun run triage                findings on the lines changed since the merge base with origin/main
 *   bun run triage --base <ref>   measure against the merge base with <ref> instead
 *   bun run triage --full         every lane on every file it covers, nothing filtered to the diff
 *
 * Advisory only: findings, and a tool that fails, still end in exit 0; it exits 2 when it cannot
 * work out the diff, 1 if the script itself breaks, and CI does not run it. A tool that is not
 * installed is skipped with an install hint; the tools, the versions it was tested with and how
 * to install them are in docs/spatial-studio/TRIAGE.md.
 *
 * Lanes, side by side (each tool runs at a lowered priority, so it does not starve other work):
 * - secrets: Betterleaks, else Gitleaks, on the commits since the merge base, read from a bare
 *   clone so that a branch's own .gitleaksignore cannot hide them;
 * - security: Opengrep, else Semgrep CE, with the rules in scripts/triage/opengrep and
 *   `--baseline-commit <merge base>`, so a finding the base already had is not reported, plus a
 *   scan of untracked files, which a baseline scan skips;
 * - dependencies, when bun.lock changed: `bun audit` and osv-scanner, kept to the packages the
 *   branch added or changed; git dependencies have no advisories and are listed for a manual look;
 * - dead code: knip with scripts/triage/knip.jsonc;
 * - CI and Docker config, when a workflow, action or Dockerfile changed: zizmor and hadolint.
 *
 * Every tool gets a minimal environment (scannerEnv): no token or credential variables. It still
 * runs as the user, so credential files under HOME stay readable (docs/spatial-studio/TRIAGE.md).
 *
 * Changed lines are `git diff -U0 <merge base>` (committed and uncommitted work) plus untracked
 * files. A finding is kept when any line it covers is one of them; a finding with no line (an
 * unused file) only when the file is new. Secrets findings come from the branch's own commits, so
 * they are kept as they are, including a secret a later commit removed: it is still in history.
 * Reviewed findings are suppressed, with a reason, in scripts/triage/ignore.
 *
 * Raw outputs, one per tool, and the combined list (report.md, findings.json) go to `.triage/`,
 * which is gitignored and rewritten on every run. Rules and configs are read from beside this
 * script, so it can triage another checkout (an older commit, a PR checked out elsewhere): run
 * `bun <this checkout>/scripts/triage.ts` from there.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { setPriority, tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { Glob } from 'bun'

export type Severity = 'high' | 'medium' | 'low'
export type LaneId = 'secrets' | 'security' | 'dependencies' | 'dead-code' | 'ci-config'

export type Finding = {
  lane: LaneId
  tool: string
  severity: Severity
  file: string
  line?: number
  endLine?: number
  rule: string
  message: string
  /** Secrets only: the commit that added it. */
  commit?: string
  /** Dead code only: how many unused exports one line stands for. */
  count?: number
  /** The dependency a finding is about, so a suppression can name it (`<rule>:<subject>`). */
  subject?: string
}

/** Lines the branch added or changed in one file of the new tree, as inclusive ranges. */
export type FileChange = { added: boolean; ranges: Array<[number, number]> }
export type DiffMap = Map<string, FileChange>

const WHOLE_FILE: [number, number] = [1, Number.MAX_SAFE_INTEGER]

// ---------------------------------------------------------------------------------------------
// Changed lines

/** Reads a path as git prints it in a patch header, quoted C-style when it has special bytes. */
export function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"')) return raw
  const bytes: number[] = []
  const body = raw.slice(1, raw.lastIndexOf('"'))
  const simple: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8 }
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'))
      continue
    }
    const next = body[i + 1] ?? ''
    if (/[0-7]/.test(next)) {
      bytes.push(Number.parseInt(body.slice(i + 1, i + 4), 8))
      i += 3
    } else {
      bytes.push(simple[next] ?? next.charCodeAt(0))
      i += 1
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

/**
 * The added and changed lines of each file in a `git diff -U0` patch, keyed by its path in the
 * new tree. A deleted file is left out, and so is a file renamed without edits: it has no header
 * lines and no changed lines.
 */
export function parseUnifiedDiff(patch: string): DiffMap {
  const files: DiffMap = new Map()
  let current: FileChange | undefined
  let added = false
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      current = undefined
      added = false
    } else if (line.startsWith('--- ') && current === undefined) {
      added = line === '--- /dev/null'
    } else if (line.startsWith('+++ ') && current === undefined) {
      // git ends the header with a tab when the path has a space in it.
      const target = line.slice(4).replace(/\t$/, '')
      if (target === '/dev/null') continue
      const path = unquoteGitPath(target).replace(/^b\//, '')
      current = { added, ranges: [] }
      files.set(path, current)
    } else if (line.startsWith('@@') && current) {
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
      if (!match) continue
      const start = Number(match[1])
      const count = match[2] === undefined ? 1 : Number(match[2])
      if (count > 0) current.ranges.push([start, start + count - 1])
    }
  }
  return files
}

/** True when any line in [start, end] was added or changed. */
export function touches(change: FileChange, start: number, end = start): boolean {
  return change.ranges.some(([a, b]) => a <= end && start <= b)
}

/** Keeps a finding on a changed line, or a line-less one in a file the branch added. */
export function onChangedLines(diff: DiffMap, finding: Pick<Finding, 'file' | 'line' | 'endLine'>) {
  const change = diff.get(finding.file)
  if (!change) return false
  if (finding.line === undefined) return change.added
  return touches(change, finding.line, Math.max(finding.line, finding.endLine ?? finding.line))
}

// ---------------------------------------------------------------------------------------------
// Suppressions

export type IgnoreEntry = {
  tool: string
  rule: string
  path: string
  line?: number
  reason: string
  source: string
}

/**
 * Parses scripts/triage/ignore: `<tool|lane|*> <rule|*> <path glob>[:<line>]  # <reason>`, one per
 * line. The rule may name the dependency too (`unlisted-dependency:iwer`). An entry without a
 * reason is not applied; it comes back in `invalid` to be reported.
 */
export function parseIgnore(text: string, name = 'ignore') {
  const entries: IgnoreEntry[] = []
  const invalid: string[] = []
  text.split('\n').forEach((raw, index) => {
    const source = `${name}:${index + 1}`
    const line = raw.trim()
    if (!line || line.startsWith('#')) return
    const hash = line.search(/\s#\s/)
    const reason =
      hash === -1
        ? ''
        : line
            .slice(hash)
            .replace(/^\s#\s*/, '')
            .trim()
    const fields = (hash === -1 ? line : line.slice(0, hash)).trim().split(/\s+/)
    if (fields.length !== 3 || !reason) {
      invalid.push(
        `${source}: expected "<tool> <rule> <path>[:<line>]  # <reason>"; entry not applied`,
      )
      return
    }
    const [tool, rule, target] = fields as [string, string, string]
    const at = /^(.*):(\d+)$/.exec(target)
    entries.push({
      tool,
      rule,
      path: at ? at[1]! : target,
      line: at ? Number(at[2]) : undefined,
      reason,
      source,
    })
  })
  return { entries, invalid }
}

export function isSuppressed(entries: IgnoreEntry[], finding: Finding): IgnoreEntry | undefined {
  return entries.find(
    (e) =>
      (e.tool === '*' || e.tool === finding.tool || e.tool === finding.lane) &&
      (e.rule === '*' ||
        e.rule === finding.rule ||
        (finding.subject !== undefined && e.rule === `${finding.rule}:${finding.subject}`)) &&
      new Glob(e.path).match(finding.file) &&
      (e.line === undefined || e.line === finding.line),
  )
}

// ---------------------------------------------------------------------------------------------
// Tool output parsers

const oneLine = (text: string, max = 150) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

export function toRepoPath(root: string, uri: string): string {
  let path = uri.replace(/^file:\/\//, '')
  try {
    path = decodeURIComponent(path)
  } catch {}
  if (isAbsolute(path)) path = relative(root, path)
  return path.replace(/\\/g, '/').replace(/^\.\//, '')
}

/**
 * Repository paths as command-line arguments: after `--`, and each starting with `./`, so a file
 * a branch names `--config=x` is read as a file, never as an option.
 */
export const fileArgs = (files: string[]) => ['--', ...files.map((f) => `./${f}`)]

type SarifLevel = 'error' | 'warning' | 'note' | 'none'
const levelSeverity: Record<SarifLevel, Severity> = {
  error: 'high',
  warning: 'medium',
  note: 'low',
  none: 'low',
}

/** Findings from a SARIF 2.1.0 log (Betterleaks, Gitleaks, zizmor, hadolint). */
export function parseSarif(
  text: string,
  meta: { lane: LaneId; tool: string; root: string },
): Finding[] {
  const log = JSON.parse(text) as {
    runs?: Array<{
      tool?: { driver?: { rules?: Array<Record<string, any>> } }
      results?: Array<Record<string, any>>
    }>
  }
  const findings: Finding[] = []
  for (const run of log.runs ?? []) {
    const rules = new Map((run.tool?.driver?.rules ?? []).map((r) => [r.id as string, r]))
    for (const result of run.results ?? []) {
      const location = result.locations?.[0]?.physicalLocation
      const uri = location?.artifactLocation?.uri
      if (typeof uri !== 'string') continue
      const rule = rules.get(result.ruleId)
      const level = (result.level ?? rule?.defaultConfiguration?.level ?? 'warning') as SarifLevel
      const region = location.region ?? {}
      findings.push({
        lane: meta.lane,
        tool: meta.tool,
        severity: levelSeverity[level] ?? 'medium',
        file: toRepoPath(meta.root, uri),
        line: typeof region.startLine === 'number' ? region.startLine : undefined,
        endLine: typeof region.endLine === 'number' ? region.endLine : undefined,
        rule: String(result.ruleId ?? 'unknown'),
        message: oneLine(
          result.message?.text ?? rule?.shortDescription?.text ?? String(result.ruleId),
        ),
        commit: result.partialFingerprints?.commitSha?.slice(0, 10),
      })
    }
  }
  return findings
}

const semgrepSeverity: Record<string, Severity> = {
  ERROR: 'high',
  WARNING: 'medium',
  INFO: 'low',
}

/** Findings from Opengrep or Semgrep `--json-output`, plus the errors worth showing. */
export function parseSemgrepJson(text: string, meta: { tool: string; root: string }) {
  const out = JSON.parse(text) as {
    results?: Array<Record<string, any>>
    errors?: Array<Record<string, any>>
  }
  const findings: Finding[] = (out.results ?? []).map((r) => ({
    lane: 'security' as const,
    tool: meta.tool,
    severity: semgrepSeverity[r.extra?.severity] ?? 'medium',
    file: toRepoPath(meta.root, r.path),
    line: r.start?.line,
    endLine: r.end?.line,
    rule: String(r.check_id).split('.').pop()!,
    message: oneLine(r.extra?.message ?? ''),
  }))
  // A file the parser could not fully read is still scanned; only other errors matter here.
  const errors = (out.errors ?? [])
    .filter((e) => !/Syntax|Pars|Lexical/i.test(JSON.stringify(e.type ?? '')))
    .map((e) => oneLine(`${[e.type].flat()[0] ?? 'error'}: ${e.message ?? ''}`, 200))
  return { findings, errors }
}

export type LockPackage = { key: string; name: string; version: string; spec: string; line: number }

/** The package entries of a text bun.lock, with the line each one starts on. */
export function readBunLock(text: string): Map<string, LockPackage> {
  const lock = Bun.JSONC.parse(text) as { packages?: Record<string, unknown[]> }
  const lines = new Map<string, number>()
  text.split('\n').forEach((line, index) => {
    const match = /^ {4}"((?:[^"\\]|\\.)+)": \[/.exec(line)
    if (match) lines.set(match[1]!, index + 1)
  })
  const packages = new Map<string, LockPackage>()
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    const spec = entry?.[0]
    if (typeof spec !== 'string') continue
    const at = spec.indexOf('@', 1)
    if (at === -1) continue
    packages.set(key, {
      key,
      name: spec.slice(0, at),
      version: spec.slice(at + 1),
      spec,
      line: lines.get(key) ?? 1,
    })
  }
  return packages
}

/** Entries the branch added or changed: a new key, or a key resolving to another spec. */
export function changedLockPackages(baseText: string | undefined, headText: string) {
  const base = baseText ? readBunLock(baseText) : new Map<string, LockPackage>()
  return [...readBunLock(headText).values()].filter((p) => base.get(p.key)?.spec !== p.spec)
}

export const isLocalSpec = (version: string) => /^(workspace|link|file|portal):/.test(version)
export const isGitSpec = (version: string) =>
  /^(github:|git\+|git:|https?:\/\/.*\.git)/.test(version)

// ---------------------------------------------------------------------------------------------
// Running tools

type RunResult = { code: number | null; stdout: string; stderr: string; error?: string }

const groups = new Set<number>()
const TOOL_TIMEOUT_MS = 10 * 60_000

function killGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal)
  } catch {}
}

/**
 * What a scanner sees of this process's environment: enough to find its binaries, caches,
 * locale, proxy and certificates, and nothing else. Scanners run where secrets live and have been
 * attacked for it, so GH_TOKEN, cloud credentials, NPM_TOKEN, API keys and any variable not named
 * here stay behind. Betterleaks and Gitleaks also lose their config variables this way, so only
 * the --config the script passes applies. Variables only: a proxy URL can carry a password, and a
 * tool runs as the user with HOME, so it can still read credential files there (~/.npmrc,
 * ~/.docker/config.json) and the keychain. Isolating those takes another user or a container.
 */
const PASSED_ENV =
  /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|TMP|TEMP|LANG|LC_[A-Z]+|TZ|TERM|XDG_(CACHE|CONFIG|DATA)_HOME|BUN_INSTALL|(HTTPS?|NO|ALL)_PROXY|(https?|no|all)_proxy|SSL_CERT_(FILE|DIR)|NODE_EXTRA_CA_CERTS|BUN_CONFIG_REGISTRY|npm_config_registry|NPM_CONFIG_REGISTRY)$/

export function scannerEnv(env: Record<string, string | undefined>): Record<string, string> {
  const kept: Record<string, string> = { NO_COLOR: '1' }
  for (const [key, value] of Object.entries(env))
    if (value !== undefined && PASSED_ENV.test(key)) kept[key] = value
  return kept
}

/** Runs a tool in its own process group at a lowered priority; never throws. */
function run(cmd: string, args: string[], opts: { cwd: string; log?: string }) {
  return new Promise<RunResult>((resolve) => {
    let stdout = ''
    let stderr = ''
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: scannerEnv(process.env),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (child.pid) {
      groups.add(child.pid)
      try {
        setPriority(child.pid, 10)
      } catch {}
    }
    child.stdout?.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr?.on('data', (chunk) => {
      stderr += chunk
    })
    const timer = setTimeout(() => {
      stderr += `\ntriage: stopped after ${TOOL_TIMEOUT_MS / 60_000} min\n`
      if (child.pid) killGroup(child.pid, 'SIGKILL')
    }, TOOL_TIMEOUT_MS)
    const finish = (result: RunResult) => {
      clearTimeout(timer)
      if (child.pid) groups.delete(child.pid)
      if (opts.log)
        writeFileSync(
          opts.log,
          `$ ${[cmd, ...args].join(' ')}\nexit ${result.code}\n\n${stdout.length < 200_000 ? stdout : '(stdout kept in the report file)'}\n${stderr}`,
        )
      resolve(result)
    }
    child.on('error', (error) => finish({ code: null, stdout, stderr, error: error.message }))
    child.on('close', (code) => finish({ code, stdout, stderr }))
  })
}

const which = (name: string) => Bun.which(name) ?? undefined

async function versionOf(bin: string, args: string[]): Promise<string | undefined> {
  const { stdout, stderr } = await run(bin, args, { cwd: process.cwd() })
  return /\d+\.\d+\.\d+/.exec(`${stdout}\n${stderr}`)?.[0]
}

/** What each tool was tried with, and how to get it (docs/spatial-studio/TRIAGE.md has more). */
export const TOOLS = {
  betterleaks: { tested: '1.10.1', install: 'release binary, see docs/spatial-studio/TRIAGE.md' },
  gitleaks: { tested: '8.30.1', install: 'brew install gitleaks' },
  opengrep: { tested: '2.1.0', install: 'release binary, see docs/spatial-studio/TRIAGE.md' },
  semgrep: { tested: '1.168.0', install: 'brew install semgrep' },
  'osv-scanner': { tested: '2.4.0', install: 'brew install osv-scanner' },
  knip: { tested: '6.50.0', install: 'bun add --global knip@6.50.0' },
  zizmor: { tested: '1.33.1', install: 'brew install zizmor' },
  hadolint: { tested: '2.14.0', install: 'brew install hadolint' },
} as const
type ToolName = keyof typeof TOOLS

// ---------------------------------------------------------------------------------------------
// Lanes

type Context = {
  root: string
  outDir: string
  configDir: string
  base?: string
  full: boolean
  dirty: boolean
  diff: DiffMap
  untracked: string[]
}

type LaneReport = {
  id: LaneId
  title: string
  tools: string[]
  findings: Finding[]
  /** Why the lane, or one of its tools, did not run. */
  skipped: string[]
  missing: ToolName[]
  errors: string[]
  notes: string[]
}

const newLane = (id: LaneId, title: string): LaneReport => ({
  id,
  title,
  tools: [],
  findings: [],
  skipped: [],
  missing: [],
  errors: [],
  notes: [],
})

async function useTool(lane: LaneReport, name: ToolName, versionArgs = ['--version']) {
  const bin = which(name)
  if (!bin) return undefined
  const version = await versionOf(bin, versionArgs)
  const tested = TOOLS[name].tested
  lane.tools.push(
    `${name} ${version ?? '?'}${version && version.split('.')[0] !== tested.split('.')[0] ? ` (tested with ${tested})` : ''}`,
  )
  return bin
}

function failed(lane: LaneReport, tool: string, result: RunResult, log: string) {
  const tail = oneLine((result.error ?? result.stderr).split('\n').slice(-4).join(' '), 200)
  lane.errors.push(`${tool} failed (exit ${result.code ?? 'none'}): ${tail} [${log}]`)
}

async function secretsLane(ctx: Context): Promise<LaneReport> {
  const lane = newLane('secrets', 'Secrets')
  const name = which('betterleaks') ? 'betterleaks' : which('gitleaks') ? 'gitleaks' : undefined
  if (!name) {
    lane.missing.push('betterleaks')
    return lane
  }
  const bin = (await useTool(lane, name, ['version']))!
  if (!ctx.base) {
    lane.skipped.push('no merge base, so no branch commits to read')
    return lane
  }
  const count = git(ctx.root, 'rev-list', '--count', `${ctx.base}..HEAD`).trim()
  if (count === '0') {
    lane.skipped.push('no commits since the merge base')
    return lane
  }
  const report = join(ctx.outDir, 'secrets.sarif')
  const log = join(ctx.outDir, 'secrets.log')
  const head = gitOk(ctx.root, 'rev-parse', 'HEAD')!
  // Both tools read .gitleaksignore (and Betterleaks .betterleaksignore) from the directory they
  // scan, whatever --gitleaks-ignore-path says, so a branch could commit one that hides its own
  // secret. They scan a bare clone instead: it shares this repository's objects, so git log sees
  // the same commits, and it has no working tree for such a file to sit in.
  const mirror = mkdtempSync(join(tmpdir(), 'triage-secrets-'))
  let result: RunResult
  try {
    const clone = Bun.spawnSync(
      ['git', 'clone', '--quiet', '--bare', '--shared', '--no-tags', ctx.root, mirror],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    if (clone.exitCode !== 0) {
      lane.errors.push(`could not make a bare clone to scan: ${oneLine(clone.stderr.toString())}`)
      return lane
    }
    result = await run(
      bin,
      [
        'git',
        '--log-opts',
        `${ctx.base}..${head}`,
        '--config',
        join(ctx.configDir, 'secrets.toml'),
        // An empty place to look for an ignore file, and inline `gitleaks:allow` not honoured.
        '--gitleaks-ignore-path',
        mirror,
        '--ignore-gitleaks-allow',
        '--redact',
        '--report-format',
        'sarif',
        '--report-path',
        report,
        '--exit-code',
        '0',
        '--no-banner',
        '--log-level',
        'error',
        mirror,
      ],
      { cwd: ctx.root, log },
    )
  } finally {
    rmSync(mirror, { recursive: true, force: true })
  }
  if (result.code !== 0 || !existsSync(report)) {
    failed(lane, name, result, log)
    return lane
  }
  lane.findings = parseSarif(readFileSync(report, 'utf8'), {
    lane: 'secrets',
    tool: name,
    root: ctx.root,
  }).map((f) => ({ ...f, severity: 'high' as const, message: `secret (${f.rule}), redacted` }))
  lane.notes.push(`read ${count} commit(s) since the merge base`)
  if (ctx.dirty) lane.notes.push('uncommitted changes are not read for secrets: commit them first')
  return lane
}

async function securityLane(ctx: Context): Promise<LaneReport> {
  const lane = newLane('security', 'Security patterns')
  const name = which('opengrep') ? 'opengrep' : which('semgrep') ? 'semgrep' : undefined
  if (!name) {
    lane.missing.push('opengrep')
    return lane
  }
  const bin = (await useTool(lane, name))!
  if (!ctx.full && !ctx.base) {
    lane.skipped.push('no merge base to compare with')
    return lane
  }
  const rules = join(ctx.configDir, 'opengrep')
  const report = join(ctx.outDir, `${name}.json`)
  const log = join(ctx.outDir, `${name}.log`)
  const args = [
    'scan',
    '--config',
    rules,
    '--no-rewrite-rule-ids',
    '--jobs',
    '2',
    '--quiet',
    // The rules' own fixtures, which match on purpose.
    '--exclude',
    'scripts/triage',
  ]
  if (name === 'opengrep') args.push('--taint-intrafile')
  else args.push('--metrics', 'off', '--disable-version-check')
  const scan = async (extra: string[], out: string, logFile: string) => {
    const result = await run(bin, [...args, '--json-output', out, ...extra], {
      cwd: ctx.root,
      log: logFile,
    })
    if (!existsSync(out) || (result.code !== 0 && result.code !== 1)) {
      failed(lane, name, result, logFile)
      return []
    }
    const parsed = parseSemgrepJson(readFileSync(out, 'utf8'), { tool: name, root: ctx.root })
    lane.errors.push(...parsed.errors.slice(0, 3).map((e) => `${name}: ${e}`))
    return parsed.findings
  }
  const findings = await scan(ctx.full ? ['.'] : ['--baseline-commit', ctx.base!, '.'], report, log)
  // A baseline scan reads only files git tracks, so untracked files get a scan of their own;
  // every line of theirs is new. The rules' fixtures are left out here too.
  const untracked = ctx.full ? [] : ctx.untracked.filter((f) => !f.startsWith('scripts/triage/'))
  if (untracked.length > 0) {
    findings.push(
      ...(await scan(
        fileArgs(untracked),
        join(ctx.outDir, `${name}-untracked.json`),
        join(ctx.outDir, `${name}-untracked.log`),
      )),
    )
    lane.notes.push(`${untracked.length} untracked file(s) scanned as new`)
  }
  lane.findings = ctx.full ? findings : findings.filter((f) => onChangedLines(ctx.diff, f))
  if (name === 'semgrep')
    lane.notes.push(
      'Semgrep CE follows taint within a function only; Opengrep also across functions',
    )
  return lane
}

async function dependenciesLane(ctx: Context): Promise<LaneReport> {
  const lane = newLane('dependencies', 'Dependencies')
  const lockPath = join(ctx.root, 'bun.lock')
  if (!existsSync(lockPath)) {
    lane.skipped.push('no bun.lock')
    return lane
  }
  if (!ctx.full && !ctx.diff.has('bun.lock')) {
    lane.skipped.push('bun.lock unchanged')
    return lane
  }
  const headText = readFileSync(lockPath, 'utf8')
  let baseText: string | undefined
  if (!ctx.full && ctx.base) {
    try {
      baseText = git(ctx.root, 'show', `${ctx.base}:bun.lock`)
    } catch {}
  }
  const changed = (
    ctx.full ? [...readBunLock(headText).values()] : changedLockPackages(baseText, headText)
  ).filter((p) => !isLocalSpec(p.version))
  if (changed.length === 0) {
    lane.skipped.push('bun.lock changed, but no package was added or moved to another version')
    return lane
  }
  lane.notes.push(`${changed.length} package version(s) added or changed in bun.lock`)
  for (const p of changed.filter((p) => isGitSpec(p.version)))
    lane.findings.push({
      lane: 'dependencies',
      tool: 'triage',
      severity: 'low',
      file: 'bun.lock',
      line: p.line,
      rule: 'git-dependency',
      subject: p.name,
      message: `${p.name} comes from ${p.version}: no advisory database covers git dependencies; read the ref by hand`,
    })

  const byName = new Map<string, LockPackage[]>()
  for (const p of changed) byName.set(p.name, [...(byName.get(p.name) ?? []), p])
  const seen = new Map<string, Finding>()
  const add = (p: LockPackage, id: string, severity: Severity, message: string, tool: string) => {
    const key = `${p.name}@${p.version}#${id}`
    const existing = seen.get(key)
    if (existing) {
      if (!existing.tool.includes(tool)) existing.tool += ` + ${tool}`
      return
    }
    const finding: Finding = {
      lane: 'dependencies',
      tool,
      severity,
      file: 'bun.lock',
      line: p.line,
      rule: id,
      subject: p.name,
      message: oneLine(`${p.name}@${p.version}: ${message}`),
    }
    seen.set(key, finding)
    lane.findings.push(finding)
  }

  const audit = async () => {
    lane.tools.push(`bun audit ${Bun.version}`)
    const log = join(ctx.outDir, 'bun-audit.log')
    const result = await run(process.execPath, ['audit', '--json'], { cwd: ctx.root, log })
    writeFileSync(join(ctx.outDir, 'bun-audit.json'), result.stdout)
    let report: Record<string, Array<Record<string, any>>>
    try {
      // No output and a failing exit is an error (offline, registry down), not a clean audit.
      if (!result.stdout.trim() && result.code !== 0) throw new Error('no report')
      report = JSON.parse(result.stdout || '{}')
    } catch {
      failed(lane, 'bun audit', result, log)
      return
    }
    for (const [pkg, advisories] of Object.entries(report)) {
      for (const p of byName.get(pkg) ?? []) {
        for (const a of Array.isArray(advisories) ? advisories : []) {
          const range = String(a.vulnerable_versions ?? '')
          if (range && !Bun.semver.satisfies(p.version, range)) continue
          const id = /GHSA-[\w-]+/.exec(String(a.url))?.[0] ?? `npm-${a.id}`
          const severity: Severity = /critical|high/.test(a.severity)
            ? 'high'
            : a.severity === 'moderate'
              ? 'medium'
              : 'low'
          add(p, id, severity, `${a.title} (vulnerable ${range})`, 'bun audit')
        }
      }
    }
  }

  const osv = async () => {
    const bin = await useTool(lane, 'osv-scanner')
    if (!bin) {
      lane.missing.push('osv-scanner')
      return
    }
    const report = join(ctx.outDir, 'osv-scanner.json')
    const log = join(ctx.outDir, 'osv-scanner.log')
    const result = await run(
      bin,
      ['scan', 'source', '--lockfile', lockPath, '--format', 'json', '--output-file', report],
      { cwd: ctx.root, log },
    )
    if (!existsSync(report) || (result.code !== 0 && result.code !== 1)) {
      failed(lane, 'osv-scanner', result, log)
      return
    }
    const out = JSON.parse(readFileSync(report, 'utf8')) as {
      results?: Array<{ packages?: Array<Record<string, any>> }>
    }
    for (const entry of (out.results ?? []).flatMap((r) => r.packages ?? [])) {
      const match = byName
        .get(entry.package?.name)
        ?.filter((p) => p.version === entry.package?.version)
      for (const p of match ?? []) {
        for (const v of entry.vulnerabilities ?? []) {
          const id = [v.id, ...(v.aliases ?? [])].find((a: string) => a.startsWith('GHSA-')) ?? v.id
          const group = (entry.groups ?? []).find((g: any) => g.ids?.includes(v.id))
          const score = Number.parseFloat(group?.max_severity ?? '')
          const severity: Severity = score >= 7 ? 'high' : score >= 4 ? 'medium' : 'low'
          add(p, id, severity, v.summary ?? v.details ?? id, 'osv-scanner')
        }
      }
    }
  }

  await Promise.all([audit(), osv()])
  return lane
}

const isTestFile = (file: string) =>
  /\.test\.[cm]?[jt]sx?$/.test(file) ||
  /(^|\/)(__tests__|__fixtures__|test-support|tests)\//.test(file)

async function deadCodeLane(ctx: Context): Promise<LaneReport> {
  const lane = newLane('dead-code', 'Dead code')
  const relevant =
    ctx.full ||
    [...ctx.diff.keys()].some(
      (f) => /^(apps|packages)\/[^/]+\//.test(f) && /(\.[cm]?[jt]sx?|package\.json)$/.test(f),
    )
  if (!relevant) {
    lane.skipped.push('no source file or package.json under apps/ or packages/ changed')
    return lane
  }
  const bin = await useTool(lane, 'knip')
  if (!bin) {
    lane.missing.push('knip')
    return lane
  }
  // knip follows `@pascal-app/...` imports through node_modules; without it every module that
  // only another workspace imports looks unused (pilot on #42: the upload entry point).
  if (!existsSync(join(ctx.root, 'node_modules'))) {
    lane.skipped.push('dependencies are not installed here; run `bun install` first')
    return lane
  }
  const log = join(ctx.outDir, 'knip.log')
  const result = await run(
    bin,
    [
      '--config',
      join(ctx.configDir, 'knip.jsonc'),
      '--reporter',
      'json',
      '--no-progress',
      '--no-exit-code',
      '--no-config-hints',
      '--no-tag-hints',
    ],
    { cwd: ctx.root, log },
  )
  writeFileSync(join(ctx.outDir, 'knip.json'), result.stdout)
  let issues: Array<Record<string, any>>
  try {
    issues = JSON.parse(result.stdout).issues ?? []
  } catch {
    failed(lane, 'knip', result, log)
    return lane
  }
  const keep = (f: Finding) => ctx.full || onChangedLines(ctx.diff, f)
  for (const issue of issues) {
    const file = String(issue.file)
    const base = { lane: 'dead-code' as const, tool: 'knip', file }
    for (const _ of issue.files ?? []) {
      const finding: Finding = {
        ...base,
        severity: 'low',
        rule: 'unused-file',
        message: 'no entry point imports this file: dead, or not wired up yet',
      }
      if (keep(finding)) lane.findings.push(finding)
    }
    // One line per file for its unused exports, so a new module does not fill the list.
    const exports = ((issue.exports ?? []) as Array<{ name: string; line?: number }>).filter((x) =>
      keep({ ...base, severity: 'low', rule: '', message: '', line: x.line ?? 1 }),
    )
    if (exports.length > 0) {
      const names = exports.map((x) => x.name)
      lane.findings.push({
        ...base,
        severity: 'low',
        line: exports[0]!.line,
        rule: 'unused-export',
        message: `exported, never imported: ${names.slice(0, 4).join(', ')}${names.length > 4 ? `, and ${names.length - 4} more` : ''}`,
        count: names.length,
      })
    }
    for (const dep of (issue.dependencies ?? []) as Array<{ name: string; line?: number }>) {
      const finding: Finding = {
        ...base,
        severity: 'low',
        line: dep.line,
        rule: 'unused-dependency',
        subject: dep.name,
        message: `${dep.name} is listed in dependencies, and nothing imports it`,
      }
      if (dep.line !== undefined && keep(finding)) lane.findings.push(finding)
    }
    // Tests resolve the root's dev dependencies; only shipped code must list what it imports.
    if (isTestFile(file)) continue
    for (const dep of (issue.unlisted ?? []) as Array<{ name: string; line?: number }>) {
      const finding: Finding = {
        ...base,
        severity: 'medium',
        line: dep.line,
        rule: 'unlisted-dependency',
        subject: dep.name,
        message: `imports ${dep.name}, which this package's package.json does not list`,
      }
      if (ctx.full || (dep.line === undefined ? ctx.diff.has(file) : keep(finding)))
        lane.findings.push(finding)
    }
  }
  lane.findings = foldIntoUnusedIndexes(lane.findings)
  return lane
}

/**
 * An unused `index` file makes everything it re-exports look unused too (pilot on #43: two new
 * module indexes, not wired up yet, turned into ten lines). Unused exports in files under the
 * directory of an unused index are folded into that index's line, as a count.
 */
export function foldIntoUnusedIndexes(findings: Finding[]): Finding[] {
  const indexDirs = findings
    .filter((f) => f.rule === 'unused-file' && /(^|\/)index\.[cm]?[jt]sx?$/.test(f.file))
    .map((f) => ({ finding: f, dir: f.file.slice(0, f.file.lastIndexOf('/') + 1) }))
  if (indexDirs.length === 0) return findings
  const folded = new Map<Finding, { exports: number; files: number }>()
  const kept = findings.filter((f) => {
    // An index re-exports shipped code, never test helpers.
    if (f.rule !== 'unused-export' || isTestFile(f.file)) return true
    const owner = indexDirs
      .filter((d) => f.file.startsWith(d.dir))
      .sort((a, b) => b.dir.length - a.dir.length)[0]
    if (!owner) return true
    const total = folded.get(owner.finding) ?? { exports: 0, files: 0 }
    folded.set(owner.finding, { exports: total.exports + (f.count ?? 1), files: total.files + 1 })
    return false
  })
  return kept.map((f) => {
    const total = folded.get(f)
    if (!total) return f
    return {
      ...f,
      message: `${f.message}; ${total.exports} unused export(s) in ${total.files} file(s) under it, most likely re-exported through it`,
    }
  })
}

const WORKFLOW = /^\.github\/(workflows\/[^/]+|actions\/.+\/action)\.ya?ml$/
const DOCKERFILE = /(^|\/)(Dockerfile(\.[^/]+)?|[^/]+\.Dockerfile)$/

async function ciConfigLane(ctx: Context): Promise<LaneReport> {
  const lane = newLane('ci-config', 'CI and Docker config')
  const tracked = ctx.full ? git(ctx.root, 'ls-files', '-z').split('\0').filter(Boolean) : []
  const pick = (re: RegExp) =>
    (ctx.full ? tracked : [...ctx.diff.keys()]).filter(
      (f) => re.test(f) && existsSync(join(ctx.root, f)),
    )
  const workflows = pick(WORKFLOW)
  const dockerfiles = pick(DOCKERFILE)
  if (workflows.length === 0 && dockerfiles.length === 0) {
    lane.skipped.push('no workflow, action or Dockerfile changed')
    return lane
  }
  const keep = (f: Finding) => ctx.full || onChangedLines(ctx.diff, f)
  const sarifTool = async (
    name: 'zizmor' | 'hadolint',
    files: string[],
    args: string[],
    what: string,
  ) => {
    if (files.length === 0) return
    const bin = await useTool(lane, name)
    if (!bin) {
      lane.missing.push(name)
      return
    }
    const log = join(ctx.outDir, `${name}.log`)
    const result = await run(bin, [...args, ...fileArgs(files)], { cwd: ctx.root, log })
    writeFileSync(join(ctx.outDir, `${name}.sarif`), result.stdout)
    try {
      lane.findings.push(
        ...parseSarif(result.stdout, { lane: 'ci-config', tool: name, root: ctx.root }).filter(
          keep,
        ),
      )
      lane.notes.push(`${name}: ${files.length} ${what}`)
    } catch {
      failed(lane, name, result, log)
    }
  }
  await Promise.all([
    // Always offline: it gets no token variable (see scannerEnv) and needs no network here. A
    // branch's own zizmor.yml is not read; inline ignores still apply, on the line they silence.
    sarifTool(
      'zizmor',
      workflows,
      ['--format', 'sarif', '--no-exit-codes', '--no-config', '--offline'],
      'workflow file(s)',
    ),
    sarifTool('hadolint', dockerfiles, ['--format', 'sarif', '--no-fail'], 'Dockerfile(s)'),
  ])
  return lane
}

// ---------------------------------------------------------------------------------------------
// Main

function git(cwd: string, ...args: string[]): string {
  return Bun.spawnSync(['git', '-c', 'core.quotePath=false', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  }).stdout.toString()
}

function gitOk(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
  return r.exitCode === 0 ? r.stdout.toString().trim() : undefined
}

function die(message: string): never {
  console.error(`triage: ${message}`)
  process.exit(2)
}

function changedLines(root: string, base: string, untracked: string[]): DiffMap {
  const patch = git(
    root,
    'diff',
    '-U0',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--find-renames',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    base,
  )
  const diff = parseUnifiedDiff(patch)
  for (const file of untracked) diff.set(file, { added: true, ranges: [WHOLE_FILE] })
  return diff
}

const SEVERITIES: Severity[] = ['high', 'medium', 'low']
const LOW_SHOWN = 8

function render(lanes: LaneReport[], kept: Finding[], capLow: boolean): string[] {
  const out: string[] = []
  for (const lane of lanes) {
    out.push('', `${lane.title}${lane.tools.length ? ` · ${lane.tools.join(', ')}` : ''}`)
    const findings = kept.filter((f) => f.lane === lane.id)
    for (const why of lane.skipped) out.push(`  · skipped: ${why}`)
    for (const tool of lane.missing)
      out.push(`  · ${tool} is not installed (install: ${TOOLS[tool].install})`)
    for (const error of lane.errors) out.push(`  ! ${error}`)
    for (const severity of SEVERITIES) {
      const list = findings
        .filter((f) => f.severity === severity)
        .sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0))
      if (list.length === 0) continue
      out.push(`  ${severity}`)
      const shown = capLow && severity === 'low' ? list.slice(0, LOW_SHOWN) : list
      for (const f of shown)
        out.push(
          `    ${f.file}${f.line ? `:${f.line}` : ''}  ${f.rule}  ${f.message}${f.commit ? ` (commit ${f.commit})` : ''}${lane.tools.length > 1 || f.tool.includes('+') ? ` [${f.tool}]` : ''}`,
        )
      if (shown.length < list.length)
        out.push(`    … and ${list.length - shown.length} more, in .triage/report.md`)
    }
    const ran = lane.tools.length > 0 && lane.skipped.length === 0 && lane.errors.length === 0
    if (ran && findings.length === 0) out.push('  none on the changed lines')
    for (const note of lane.notes) out.push(`  · ${note}`)
  }
  return out
}

async function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h')) {
    const doc = readFileSync(import.meta.path, 'utf8')
      .split('*/')[0]!
      .split('\n')
      .slice(2)
    console.log(doc.map((l) => l.replace(/^ \* ?/, '')).join('\n'))
    return 0
  }
  let baseRef = 'origin/main'
  let full = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--full') full = true
    else if (arg === '--base' && argv[i + 1]) baseRef = argv[++i]!
    else if (arg.startsWith('--base=')) baseRef = arg.slice('--base='.length)
    else die(`unknown option ${arg}; the options are --base <ref>, --full and --help`)
  }

  const root =
    gitOk(process.cwd(), 'rev-parse', '--show-toplevel') ?? die('not in a git repository')
  const configDir = join(import.meta.dir, 'triage')
  const outDir = join(root, '.triage')
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })

  const warnings: string[] = []
  let base: string | undefined
  if (!gitOk(root, 'rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`)) {
    if (!full) die(`${baseRef} was not found: run \`git fetch origin main\`, or pass --base <ref>`)
    warnings.push(`${baseRef} was not found, so the secrets lane has no commits to read`)
  } else {
    base = gitOk(root, 'merge-base', 'HEAD', baseRef)
    if (!base && !full) die(`HEAD and ${baseRef} have no merge base (a shallow clone?)`)
  }
  const dirty = (gitOk(root, 'status', '--porcelain') ?? '') !== ''
  if (dirty) warnings.push('the tree has uncommitted changes: they are triaged, except for secrets')
  const untracked = git(root, 'ls-files', '--others', '--exclude-standard', '-z')
    .split('\0')
    .filter(Boolean)
  const diff = base ? changedLines(root, base, untracked) : new Map<string, FileChange>()
  const ignoreFiles = ['.gitleaksignore', '.betterleaksignore'].filter(
    (f) =>
      existsSync(join(root, f)) || [...diff.keys()].some((d) => d.endsWith(`/${f}`) || d === f),
  )
  if (ignoreFiles.length > 0)
    warnings.push(
      `${ignoreFiles.join(' and ')} found in this checkout or the branch: triage does not apply it, but read what it would hide`,
    )
  const selfChanged = [...diff.keys()].filter(
    (f) => f === 'scripts/triage.ts' || f.startsWith('scripts/triage/'),
  )
  if (selfChanged.length > 0)
    warnings.push(
      `this branch changes triage itself (${selfChanged.slice(0, 2).join(', ')}${selfChanged.length > 2 ? `, and ${selfChanged.length - 2} more` : ''}): read those changes before trusting a quiet result`,
    )

  const ignorePath = join(configDir, 'ignore')
  const ignore = existsSync(ignorePath)
    ? parseIgnore(readFileSync(ignorePath, 'utf8'), 'scripts/triage/ignore')
    : { entries: [], invalid: [] }
  warnings.push(...ignore.invalid)

  const ctx: Context = { root, outDir, configDir, base, full, dirty, diff, untracked }
  const header = full
    ? `triage --full: every file each lane covers; raw output in .triage/`
    : `triage: ${diff.size} changed file(s) since ${base!.slice(0, 10)} (merge base with ${baseRef}); raw output in .triage/`
  console.log(header)
  for (const warning of warnings) console.log(`! ${warning}`)

  const lanes = await Promise.all([
    secretsLane(ctx),
    securityLane(ctx),
    dependenciesLane(ctx),
    deadCodeLane(ctx),
    ciConfigLane(ctx),
  ])
  const all = lanes.flatMap((l) => l.findings)
  const suppressed = all.filter((f) => isSuppressed(ignore.entries, f))
  const kept = all.filter((f) => !suppressed.includes(f))

  const counts = SEVERITIES.map((s) => `${kept.filter((f) => f.severity === s).length} ${s}`)
  const summary = [
    '',
    `${kept.length} finding(s) ${full ? 'in all' : 'on changed lines'}: ${counts.join(', ')}${suppressed.length ? `; ${suppressed.length} suppressed by scripts/triage/ignore` : ''}`,
  ]
  const missing = [...new Set(lanes.flatMap((l) => l.missing))]
  if (missing.length > 0)
    summary.push(`not installed: ${missing.join(', ')} (see docs/spatial-studio/TRIAGE.md)`)
  summary.push('advisory only: read each finding in context; full list in .triage/report.md')

  console.log([...render(lanes, kept, true), ...summary].join('\n'))
  writeFileSync(
    join(outDir, 'report.md'),
    `${[header, ...warnings.map((w) => `! ${w}`), ...render(lanes, kept, false), ...summary].join('\n')}\n`,
  )
  writeFileSync(
    join(outDir, 'findings.json'),
    `${JSON.stringify({ base, full, findings: kept, suppressed, lanes: lanes.map(({ findings, ...l }) => l) }, null, 2)}\n`,
  )
  return 0
}

if (import.meta.main) {
  process.on('exit', () => {
    for (const pid of groups) killGroup(pid, 'SIGKILL')
  })
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
    process.on(signal, () => {
      for (const pid of groups) killGroup(pid, 'SIGTERM')
      process.exit(130)
    })
  try {
    process.exit(await main())
  } catch (error) {
    console.error(`triage: error in the script: ${error instanceof Error ? error.stack : error}`)
    process.exit(1)
  }
}
