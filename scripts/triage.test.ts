import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  changedLockPackages,
  type Finding,
  fileArgs,
  foldIntoUnusedIndexes,
  isGitSpec,
  isLocalSpec,
  isSuppressed,
  onChangedLines,
  parseIgnore,
  parseSarif,
  parseSemgrepJson,
  parseUnifiedDiff,
  readBunLock,
  scannerEnv,
  touches,
  unquoteGitPath,
} from './triage'

const finding = (over: Partial<Finding>): Finding => ({
  lane: 'security',
  tool: 'opengrep',
  severity: 'high',
  file: 'a.ts',
  rule: 'rule',
  message: 'message',
  ...over,
})

describe('parseUnifiedDiff', () => {
  const patch = [
    'diff --git a/src/edit.ts b/src/edit.ts',
    'index 1111111..2222222 100644',
    '--- a/src/edit.ts',
    '+++ b/src/edit.ts',
    '@@ -3 +3 @@ export const a = 1',
    '-old',
    '+new',
    '@@ -10,0 +11,3 @@',
    '+--- an added line that looks like a header',
    '+++ another one',
    '+x',
    '@@ -20,2 +23,0 @@',
    '-gone',
    '-gone too',
    'diff --git a/src/new.ts b/src/new.ts',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/src/new.ts',
    '@@ -0,0 +1,2 @@',
    '+one',
    '+two',
    'diff --git a/src/removed.ts b/src/removed.ts',
    'deleted file mode 100644',
    '--- a/src/removed.ts',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '--- a removed line that looks like a header',
    '-two',
    'diff --git "a/odd \\"name\\".ts" "b/odd \\"name\\".ts"',
    '--- "a/odd \\"name\\".ts"',
    '+++ "b/odd \\"name\\".ts"',
    '@@ -1 +1,2 @@',
    '-a',
    '+b',
    '+c',
  ].join('\n')
  const diff = parseUnifiedDiff(patch)

  test('reads the new-side ranges of each hunk, skipping pure deletions', () => {
    expect(diff.get('src/edit.ts')).toEqual({
      added: false,
      ranges: [
        [3, 3],
        [11, 13],
      ],
    })
  })

  test('marks an added file and covers all of its lines', () => {
    expect(diff.get('src/new.ts')).toEqual({ added: true, ranges: [[1, 2]] })
  })

  test('leaves a deleted file out, even when its lines look like headers', () => {
    expect(diff.has('src/removed.ts')).toBe(false)
    expect([...diff.keys()]).toEqual(['src/edit.ts', 'src/new.ts', 'odd "name".ts'])
  })

  test('unquotes paths git quotes', () => {
    expect(diff.get('odd "name".ts')?.ranges).toEqual([[1, 2]])
    expect(unquoteGitPath('"b/caf\\303\\251\\tx.ts"')).toBe('b/café\tx.ts')
    expect(unquoteGitPath('b/plain.ts')).toBe('b/plain.ts')
  })
})

describe('changed-line filter', () => {
  const diff = parseUnifiedDiff(
    [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -5,0 +6,2 @@',
      '+x',
      '+y',
      'diff --git a/new.ts b/new.ts',
      '--- /dev/null',
      '+++ b/new.ts',
      '@@ -0,0 +1 @@',
      '+z',
    ].join('\n'),
  )

  test('touches compares inclusive ranges', () => {
    const change = diff.get('a.ts')!
    expect(touches(change, 6)).toBe(true)
    expect(touches(change, 7)).toBe(true)
    expect(touches(change, 5)).toBe(false)
    expect(touches(change, 8)).toBe(false)
    expect(touches(change, 1, 6)).toBe(true)
    expect(touches(change, 7, 30)).toBe(true)
  })

  test.each([
    ['a finding on an added line', { file: 'a.ts', line: 7 }, true],
    ['a finding that only starts before the change', { file: 'a.ts', line: 4, endLine: 6 }, true],
    ['a finding beside the change', { file: 'a.ts', line: 5 }, false],
    ['a finding in an unchanged file', { file: 'b.ts', line: 1 }, false],
    ['a line-less finding in a changed file', { file: 'a.ts' }, false],
    ['a line-less finding in a new file', { file: 'new.ts' }, true],
    ['an end line before the start line', { file: 'a.ts', line: 7, endLine: 1 }, true],
  ])('%s', (_label, where, kept) => {
    expect(onChangedLines(diff, where)).toBe(kept)
  })

  test('agrees with what git itself prints for a real repository', () => {
    const dir = mkdtempSync(join(tmpdir(), 'triage-test-'))
    const git = (...args: string[]) =>
      Bun.spawnSync(['git', '-c', 'core.quotePath=false', ...args], {
        cwd: dir,
        stdout: 'pipe',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 't',
          GIT_AUTHOR_EMAIL: 't@example.invalid',
          GIT_COMMITTER_NAME: 't',
          GIT_COMMITTER_EMAIL: 't@example.invalid',
        },
      }).stdout.toString()
    try {
      git('init', '-q')
      writeFileSync(join(dir, 'kept.ts'), 'a\nb\nc\nd\n')
      writeFileSync(join(dir, 'moved.ts'), 'one\ntwo\nthree\nfour\nfive\nsix\n')
      writeFileSync(join(dir, 'gone.ts'), 'x\n')
      git('add', '.')
      git('commit', '-qm', 'base')
      writeFileSync(join(dir, 'kept.ts'), 'a\nB\nc\nd\ne\n')
      rmSync(join(dir, 'gone.ts'))
      git('mv', 'moved.ts', 'with space.ts')
      writeFileSync(join(dir, 'with space.ts'), 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n')
      writeFileSync(join(dir, 'fresh.ts'), '1\n2\n')
      git('add', '-A')
      const patch = git(
        'diff',
        '-U0',
        '--no-color',
        '--find-renames',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        '--cached',
        'HEAD',
      )
      const diff = parseUnifiedDiff(patch)
      expect(Object.fromEntries(diff)).toEqual({
        'fresh.ts': { added: true, ranges: [[1, 2]] },
        'kept.ts': {
          added: false,
          ranges: [
            [2, 2],
            [5, 5],
          ],
        },
        'with space.ts': { added: false, ranges: [[7, 7]] },
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('suppressions', () => {
  const text = [
    '# a comment',
    '',
    'hadolint DL3008 docs/**  # benchmark images',
    'secrets * apps/editor/a.test.ts:12  # placeholder',
    'opengrep some-rule src/x.ts',
    'opengrep some-rule src/x.ts # ',
    'two fields  # reason',
  ].join('\n')
  const { entries, invalid } = parseIgnore(text, 'ignore')

  test('reads entries and refuses the ones without a reason', () => {
    expect(entries.map((e) => [e.tool, e.rule, e.path, e.line, e.reason])).toEqual([
      ['hadolint', 'DL3008', 'docs/**', undefined, 'benchmark images'],
      ['secrets', '*', 'apps/editor/a.test.ts', 12, 'placeholder'],
    ])
    expect(invalid.map((line) => line.split(':')[0] + line.split(':')[1]!.slice(0, 2))).toEqual([
      'ignore5',
      'ignore6',
      'ignore7',
    ])
  })

  test('matches by tool or lane, rule, path glob and line', () => {
    const lint = finding({ lane: 'ci-config', tool: 'hadolint', rule: 'DL3008' })
    expect(isSuppressed(entries, { ...lint, file: 'docs/x/occt.Dockerfile' })).toBeDefined()
    expect(isSuppressed(entries, { ...lint, file: 'Dockerfile' })).toBeUndefined()
    expect(isSuppressed(entries, { ...lint, file: 'docs/a', rule: 'DL3003' })).toBeUndefined()
    const secret = finding({ lane: 'secrets', tool: 'betterleaks', file: 'apps/editor/a.test.ts' })
    expect(isSuppressed(entries, { ...secret, line: 12 })).toBeDefined()
    expect(isSuppressed(entries, { ...secret, line: 13 })).toBeUndefined()
  })

  test('a rule can name one dependency', () => {
    const { entries } = parseIgnore(
      'knip unlisted-dependency:iwer apps/editor/next.config.ts  # alias',
    )
    const unlisted = finding({
      lane: 'dead-code',
      tool: 'knip',
      rule: 'unlisted-dependency',
      file: 'apps/editor/next.config.ts',
    })
    expect(isSuppressed(entries, { ...unlisted, subject: 'iwer' })).toBeDefined()
    expect(isSuppressed(entries, { ...unlisted, subject: 'zod' })).toBeUndefined()
    expect(isSuppressed(entries, unlisted)).toBeUndefined()
  })
})

describe('file arguments', () => {
  test('come after -- and start with ./', () => {
    expect(fileArgs(['--config=x.Dockerfile', 'a b/Dockerfile'])).toEqual([
      '--',
      './--config=x.Dockerfile',
      './a b/Dockerfile',
    ])
  })

  test.skipIf(!Bun.which('hadolint'))(
    'a file named like an option stays a file for hadolint',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'triage-hadolint-'))
      try {
        writeFileSync(join(dir, 'cfg.Dockerfile'), 'FROM alpine:3.20\nRUN cd /tmp && ls\n')
        writeFileSync(join(dir, '--config=cfg.Dockerfile'), 'ignored: [DL3003]\n')
        const files = ['--config=cfg.Dockerfile', 'cfg.Dockerfile']
        const result = Bun.spawnSync(
          ['hadolint', '--format', 'sarif', '--no-fail', ...fileArgs(files)],
          { cwd: dir, stdout: 'pipe', stderr: 'pipe' },
        )
        const findings = parseSarif(result.stdout.toString(), {
          lane: 'ci-config',
          tool: 'hadolint',
          root: dir,
        })
        expect(findings.some((f) => f.rule === 'DL3003' && f.file === 'cfg.Dockerfile')).toBe(true)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
})

describe('tool output', () => {
  test('SARIF: level, relative paths, commit and the rule default level', () => {
    const sarif = JSON.stringify({
      runs: [
        {
          tool: {
            driver: { rules: [{ id: 'DL3003', defaultConfiguration: { level: 'note' } }] },
          },
          results: [
            {
              ruleId: 'DL3003',
              message: { text: 'Use WORKDIR\n  to switch' },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: 'file:///repo/Dockerfile' },
                    region: { startLine: 25 },
                  },
                },
              ],
            },
            {
              ruleId: 'unpinned-uses',
              level: 'error',
              message: { text: 'unpinned' },
              partialFingerprints: { commitSha: '0123456789abcdef' },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: '.github/workflows/ci.yml' },
                    region: { startLine: 3, endLine: 4 },
                  },
                },
              ],
            },
          ],
        },
      ],
    })
    expect(parseSarif(sarif, { lane: 'ci-config', tool: 'x', root: '/repo' })).toEqual([
      finding({
        lane: 'ci-config',
        tool: 'x',
        severity: 'low',
        file: 'Dockerfile',
        line: 25,
        endLine: undefined,
        rule: 'DL3003',
        message: 'Use WORKDIR to switch',
        commit: undefined,
      }),
      finding({
        lane: 'ci-config',
        tool: 'x',
        severity: 'high',
        file: '.github/workflows/ci.yml',
        line: 3,
        endLine: 4,
        rule: 'unpinned-uses',
        message: 'unpinned',
        commit: '0123456789',
      }),
    ])
  })

  test('Opengrep JSON: short rule ids, severities, and only errors that matter', () => {
    const out = JSON.stringify({
      results: [
        {
          check_id: 'scripts.triage.opengrep.shell-command-built-at-run-time',
          path: 'packages/cli/src/a.ts',
          start: { line: 4 },
          end: { line: 5 },
          extra: { severity: 'WARNING', message: 'A shell runs\na command' },
        },
      ],
      errors: [
        { type: ['PartialParsing', {}], message: 'Syntax error at line x' },
        { type: 'Timeout', message: 'rule took too long' },
      ],
    })
    expect(parseSemgrepJson(out, { tool: 'opengrep', root: '/repo' })).toEqual({
      findings: [
        finding({
          file: 'packages/cli/src/a.ts',
          line: 4,
          endLine: 5,
          severity: 'medium',
          rule: 'shell-command-built-at-run-time',
          message: 'A shell runs a command',
        }),
      ],
      errors: ['Timeout: rule took too long'],
    })
  })
})

describe('bun.lock', () => {
  const lock = (packages: Record<string, string[]>) =>
    `{\n  "lockfileVersion": 1,\n  "packages": {\n${Object.entries(packages)
      .map(([key, entry]) => `    "${key}": ${JSON.stringify(entry)},\n`)
      .join('')}  }\n}\n`
  const base = lock({
    zod: ['zod@4.6.7', '', {}, 'sha512-a'],
    'semver/sub': ['semver@6.3.1', '', {}, 'sha512-b'],
    '@pascal-app/core': ['@pascal-app/core@workspace:packages/core'],
  })
  const head = lock({
    zod: ['zod@4.6.8', '', {}, 'sha512-c'],
    'semver/sub': ['semver@6.3.1', '', {}, 'sha512-b'],
    '@pascal-app/core': ['@pascal-app/core@workspace:packages/core'],
    '@mint/plugin': ['@mint/plugin@github:mint/plugin#902c546', {}, 'mint-plugin-902c546'],
  })

  test('reads names, versions and the line each entry starts on', () => {
    const packages = readBunLock(head)
    expect(packages.get('semver/sub')).toEqual({
      key: 'semver/sub',
      name: 'semver',
      version: '6.3.1',
      spec: 'semver@6.3.1',
      line: 5,
    })
    expect(packages.get('@mint/plugin')?.name).toBe('@mint/plugin')
  })

  test('lists only what the branch added or moved to another version', () => {
    expect(changedLockPackages(base, head).map((p) => p.spec)).toEqual([
      'zod@4.6.8',
      '@mint/plugin@github:mint/plugin#902c546',
    ])
    expect(changedLockPackages(undefined, head)).toHaveLength(4)
  })

  test('tells git and local dependencies apart', () => {
    expect(isGitSpec('github:mint/plugin#902c546')).toBe(true)
    expect(isGitSpec('git+https://example.invalid/a.git')).toBe(true)
    expect(isGitSpec('4.6.8')).toBe(false)
    expect(isLocalSpec('workspace:packages/core')).toBe(true)
    expect(isLocalSpec('4.6.8')).toBe(false)
  })
})

describe('foldIntoUnusedIndexes', () => {
  const dead = (file: string, rule: string, count?: number) =>
    finding({ lane: 'dead-code', tool: 'knip', severity: 'low', file, rule, count })

  test('folds unused exports under an unused index into its line, keeping test helpers', () => {
    const folded = foldIntoUnusedIndexes([
      dead('pkg/src/queue/index.ts', 'unused-file'),
      dead('pkg/src/queue/store.ts', 'unused-export', 4),
      dead('pkg/src/queue/deep/disk.ts', 'unused-export', 1),
      dead('pkg/src/queue/test-support/runners.ts', 'unused-export', 1),
      dead('pkg/src/other.ts', 'unused-export', 2),
    ])
    expect(folded.map((f) => [f.file, f.rule])).toEqual([
      ['pkg/src/queue/index.ts', 'unused-file'],
      ['pkg/src/queue/test-support/runners.ts', 'unused-export'],
      ['pkg/src/other.ts', 'unused-export'],
    ])
    expect(folded[0]!.message).toContain('5 unused export(s) in 2 file(s) under it')
  })

  test('leaves the list alone without an unused index', () => {
    const list = [dead('pkg/a.ts', 'unused-file'), dead('pkg/b.ts', 'unused-export', 3)]
    expect(foldIntoUnusedIndexes(list)).toEqual(list)
  })
})

test('scanners get no tokens or credentials from the environment', () => {
  const env = scannerEnv({
    PATH: '/usr/bin',
    HOME: '/home/r',
    LC_ALL: 'en_GB.UTF-8',
    HTTPS_PROXY: 'http://proxy.invalid:3128',
    NODE_EXTRA_CA_CERTS: '/etc/ca.pem',
    GH_TOKEN: 'x',
    GITHUB_TOKEN: 'x',
    AWS_SECRET_ACCESS_KEY: 'x',
    AZURE_CLIENT_SECRET: 'x',
    NPM_TOKEN: 'x',
    ANTHROPIC_API_KEY: 'x',
    GITLEAKS_CONFIG: '/tmp/allow-everything.toml',
    PASCAL_SCENE_API_TOKEN: 'x',
    UNSET: undefined,
  })
  expect(env).toEqual({
    NO_COLOR: '1',
    PATH: '/usr/bin',
    HOME: '/home/r',
    LC_ALL: 'en_GB.UTF-8',
    HTTPS_PROXY: 'http://proxy.invalid:3128',
    NODE_EXTRA_CA_CERTS: '/etc/ca.pem',
  })
})

// End to end in a throwaway repository: a committed .gitleaksignore must not hide the branch's own
// secret, and an untracked file must still reach the security rules.
const secretsTool = Bun.which('betterleaks') ?? Bun.which('gitleaks')
const rulesEngine = Bun.which('opengrep') ?? Bun.which('semgrep')
test.skipIf(!secretsTool || !rulesEngine)(
  'a branch cannot hide its secret with .gitleaksignore, and untracked files are scanned',
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'triage-e2e-'))
    const run = (...args: string[]) =>
      Bun.spawnSync(args, {
        cwd: dir,
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 't',
          GIT_AUTHOR_EMAIL: 't@example.invalid',
          GIT_COMMITTER_NAME: 't',
          GIT_COMMITTER_EMAIL: 't@example.invalid',
        },
      })
    const git = (...args: string[]) =>
      run('git', ...args)
        .stdout.toString()
        .trim()
    try {
      git('init', '-q')
      writeFileSync(join(dir, 'README'), 'base\n')
      git('add', '.')
      git('commit', '-qm', 'base')
      git('update-ref', 'refs/remotes/origin/main', 'HEAD')
      // A made-up value in the shape of a GitHub token, so the default rules match it.
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
      const fake = Array.from(crypto.getRandomValues(new Uint8Array(36)), (b) => alphabet[b % 62])
      mkdirSync(join(dir, 'src'))
      writeFileSync(join(dir, 'src/d.ts'), `export const key = 'ghp_${fake.join('')}'\n`)
      git('add', '.')
      git('commit', '-qm', 'token')
      writeFileSync(
        join(dir, '.gitleaksignore'),
        `${git('rev-parse', 'HEAD')}:src/d.ts:github-pat:1\n`,
      )
      git('add', '.')
      git('commit', '-qm', 'hide it')
      mkdirSync(join(dir, 'packages/x/src'), { recursive: true })
      writeFileSync(
        join(dir, 'packages/x/src/run.ts'),
        // The fixture's own source text, with a template literal in it.
        [
          "import { exec } from 'node:child_process'",
          `export const go = (name: string) => exec(\`convert \${name}\`)`,
          '',
        ].join('\n'),
      )
      const result = run(process.execPath, join(import.meta.dir, 'triage.ts'))
      const output = result.stdout.toString()
      expect(result.exitCode).toBe(0)
      expect(output).toContain('src/d.ts:1  github-pat')
      expect(output).toContain('.gitleaksignore found in this checkout or the branch')
      expect(output).toContain('packages/x/src/run.ts:2  shell-command-built-at-run-time')
      expect(output).toContain('1 untracked file(s) scanned as new')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
  120_000,
)

// The rules' fixtures annotate what each rule must and must not match.
const ruleTester = Bun.which('opengrep')
  ? ['opengrep', 'test']
  : Bun.which('semgrep')
    ? ['semgrep', 'test']
    : undefined
test.skipIf(!ruleTester)(
  'every security rule matches its fixture exactly',
  () => {
    const result = Bun.spawnSync([...ruleTester!, join(import.meta.dir, 'triage', 'opengrep')], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const output = `${result.stdout}${result.stderr}`
    expect(output).toContain('All tests passed')
    expect(result.exitCode).toBe(0)
  },
  120_000,
)
