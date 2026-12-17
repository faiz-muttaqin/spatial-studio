# Pre-review triage

`bun run triage` runs the static scanners installed on the machine and prints what they report on the lines the current branch changed, grouped by tool and severity, with `file:line`, the rule id and one line of message. It is for the reviewer (a person or an agent) of a large pull request: read the short list first, then the diff. It is advisory: findings, and a tool that fails, still end in exit 0, and CI does not run it. It exits 2 with a message only when it cannot work out the diff (no `origin/main`, no merge base, an unknown option), and 1 if the script itself breaks. It changes no product code. A tool that is not installed is skipped with an install hint.

```bash
git fetch origin main
```

```bash
bun run triage
```

- `--base <ref>`: measure against the merge base with `<ref>` instead of `origin/main`.
- `--full`: run every lane on every file it covers and keep every finding (an audit, not a review; about 20 s here). The secrets lane still reads only the branch's commits.

Raw output, one file per tool, and the combined list (`report.md`, `findings.json`) go to `.triage/`, which is gitignored and rewritten on every run. The rules and configs are read from beside the script, so a reviewer can triage another checkout (a PR checked out in a worktree, an older commit) with `bun <this checkout>/scripts/triage.ts --base <ref>` run from there. Install that checkout's dependencies first: knip needs `node_modules` and skips itself without it, and it runs on Node, so `node` must be on `PATH`.

Biome and its GritQL architecture plugins already cover lint and package boundaries in CI, so triage does not repeat them.

## Lanes

All lanes run side by side, each tool at a lowered priority (nice 10), so a run does not starve builds on a shared machine. On the pilot PRs a run took 1 to 4 s.

| Lane | Tool (fallback) | When | What is kept |
|---|---|---|---|
| Secrets | Betterleaks (Gitleaks) | the branch has commits since the merge base | everything found in those commits, redacted; a secret a later commit removed is still in history, so it stays |
| Security patterns | Opengrep (Semgrep CE) | always | findings new since the merge base (`--baseline-commit`) on changed lines |
| Dependencies | `bun audit` and osv-scanner | `bun.lock` changed | advisories for package versions the branch added or changed, merged when both tools report one; git dependencies listed for a manual look |
| Dead code | knip | a source file or `package.json` under `apps/` or `packages/` changed | unused files the branch added, unused exports on added lines, unused dependencies on changed `package.json` lines, imports a shipped file's package does not list |
| CI and Docker config | zizmor, hadolint | a workflow, action or Dockerfile changed | findings on changed lines |

Changed lines are `git diff -U0 <merge base>`, so uncommitted work counts, plus untracked files. A finding is kept when any line it covers was added or changed. One with no line (an unused file) is kept only when the file is new. Opengrep's baseline scan reads only files git tracks, so untracked files get a second scan of their own, with every line new. Uncommitted work is not read for secrets; commit it first. Files are passed to tools after `--` and as `./path`, so a file named like an option is read as a file.

### Security rules

The rules live in `scripts/triage/opengrep/`, one YAML file per rule with a fixture of the same name whose `// ruleid:` and `// ok:` comments say what must and must not match. `bun test ./scripts/triage.test.ts` runs those fixtures when Opengrep or Semgrep is installed. A rule is kept only if it targets this codebase, has no noisy matches on the current tree and states why in its `metadata.why`. Run over the whole of `apps/` and `packages/`, the set matches six places, all deliberate (the self-host gate's lists and the two intended `skipAuth` calls), and these only show when their lines change.

| Rule | Severity | Reports |
|---|---|---|
| `self-guarded-route-without-guard` | high | a handler under `/api/scenes`, `/api/artifacts` or `/api/imports` (the prefixes `apps/editor/proxy.ts` leaves to the route) that never calls `guardSceneApiRequest`, directly or through one function of the same file it delegates to, and is not the public read (`validatePublicReadRateLimit`); a chain of two helpers is still reported |
| `scene-api-guard-skips-auth` | medium | `guardSceneApiRequest(request, { skipAuth: true })`: the handler must check a credential of its own |
| `self-host-gate-exemption` | medium | an edit to `OPEN_PATHS`, `OPEN_PREFIXES`, `SELF_GUARDED_API_PREFIXES` or the proxy matcher |
| `shell-command-built-at-run-time` | high | `exec`/`execSync` of a computed string, `spawn`/`execFile` with `shell` and a computed command or arguments, `sh -c <computed>` through `child_process` or `Bun.spawn`, in `apps/` and `packages/` outside tests and scripts |
| `request-input-to-filesystem-path` | high | taint from a route handler's request (body, query, headers, route params) or an MCP tool's input to an `fs` or `Bun.file` path; `basename`, number parsing, a regex test a `startsWith` prefix check, or a call named like a check with the value in any argument (`isPathInside(root, target)`, `isSafe…`, `validate…`) ends it |
| `request-input-to-outgoing-request` | high | the same sources reaching the URL of `fetch` or `http(s).request`, including `new URL(input, base)`, which ignores the base for an absolute input; `encodeURIComponent` ends it |
| `mcp-fetch-without-safe-fetch` | low | plain `fetch` of a computed URL in `packages/mcp/src`, where `safeFetch` exists for agent-supplied URLs; low because it cannot see where the URL comes from |
| `credential-in-log` | medium | `console.*` printing a secret env var, an `authorization` or cookie header, or a value named like a credential (`password`, `apiKey`, `accessToken`, …); `Boolean(token)` or `token.length` are not reported |

Taint is followed within one file (Opengrep's `--taint-intrafile` follows calls between its functions; Semgrep CE stays inside one function). It never follows imports, and route handlers here hand their input to stores in other modules, so these two rules miss more than they catch. That is the intended trade: a direct path from a request to a sink is worth a look every time.

### Deliberately not reported

- knip: unused exported types, duplicate exports, class and enum members, dev dependencies, binaries and unresolved imports. They are frequent in a monorepo whose packages publish types, they are what the type check already catches, or they cost nothing at run time. Unlisted imports in test files are dropped too, as tests resolve the root's dev dependencies. Unused exports under an unused `index` file are folded into that file's line: they look unused only because the index is.
- hadolint `DL3008` (pin apt versions) under `docs/spatial-studio/benchmarks/`, suppressed in `scripts/triage/ignore`: the benchmark images pin their base image and take current apt packages on purpose.
- knip `unlisted-dependency` for `iwer` and `@iwer/devui` in `apps/editor/next.config.ts`, suppressed by name: they are Turbopack `resolveAlias` keys, not imports.
- Community rule packs (`--config auto`, registry packs) are not used: on this codebase they would bury the list.

## Suppressions and trust

Suppress a finding you have reviewed in `scripts/triage/ignore`, one per line, with a reason (an entry without one is reported and not applied). A dependency finding can be suppressed for one dependency only, as `<rule>:<name>`:

```text
<tool or lane or *> <rule or *> <path glob>[:<line>]  # <why this is not a problem>
```

Triage may run on a branch you do not trust yet, so a branch must not be able to quiet findings about itself:

- the secrets lane always passes `scripts/triage/secrets.toml` (the tool's default rules plus one narrow allowlist: placeholder words such as `secret` as the whole value, in test files only), ignores a branch's `.gitleaks.toml` and inline `gitleaks:allow` comments, and never turns on Betterleaks' `--validation`, which would send found secrets to live APIs. Both tools read a `.gitleaksignore` (and Betterleaks a `.betterleaksignore`) from the directory they scan whatever `--gitleaks-ignore-path` says, so the lane scans a bare clone that shares the repository's objects: the same commits, and no working tree for such a file to sit in. Triage also warns when either file is in the checkout or the branch;
- zizmor runs with `--no-config`, so a branch's `zizmor.yml` is not read; an inline `# zizmor: ignore[...]` still applies, and it sits on the line it silences, in the diff;
- triage prints a warning when the branch changes `scripts/triage.ts` or anything under `scripts/triage/`, the ignore file included.

Scanners run where credentials live, and attackers have gone after scanners for exactly that, so triage withholds what it can:

- every tool runs with a minimal environment (`scannerEnv` in the script): `PATH`, `HOME`, temp, locale, proxy and CA certificate settings and the npm registry URL. Environment variables such as `GH_TOKEN`, cloud keys, `NPM_TOKEN` and API keys are not passed on, and neither is anything else in your shell. A proxy URL with a password in it is passed on, as the network lanes need it;
- that covers environment variables only. Each tool still runs as your user, with your `HOME`, so it can read credential files there (`~/.npmrc`, `~/.docker/config.json`, a `gh` or cloud CLI config, `~/.semgrep/settings.yml`) and ask the macOS keychain, as any program you run can. Triage does not stop that; it relies on the tools being the verified releases below. For stronger isolation, run triage as a user, or in a container, whose home holds no credentials;
- zizmor always runs `--offline`, Opengrep only with the local rules, and nothing runs in a mode that sends a found secret anywhere;
- what does leave the machine: `bun audit` and osv-scanner send the lockfile's package names and versions to the npm registry and to osv.dev. Nothing sends source code.

Opengrep, Betterleaks, osv-scanner, zizmor and hadolint read files without running them. knip loads some project config files to find entry points, which runs code from the branch, as `bun run verify` and the tests do anyway.

## Installing the tools

None of these is a repository dependency. Install the ones you want; triage runs what it finds. Prefer a release at least 14 days old, so a compromised release has time to be noticed and pulled; that is why the versions below are not the newest. Trivy is left out: its release channel was compromised in March 2026.

| Tool | Tested version | Install |
|---|---|---|
| Betterleaks | 1.10.1 | release binary, checksum and Sigstore signature checked (below) |
| Gitleaks (fallback) | 8.30.1 | `brew install gitleaks` |
| Opengrep | 2.1.0 | release binary, digest and Sigstore signature checked (below) |
| Semgrep CE (fallback) | 1.168.0 | `brew install semgrep` |
| osv-scanner | 2.4.0 | `brew install osv-scanner` |
| knip | 6.50.0 | `bun add --global knip@6.50.0` (bun checks the registry's sha512 integrity) |
| zizmor | 1.33.1 | `brew install zizmor` |
| hadolint | 2.14.0 | `brew install hadolint` |
| cosign (to check signatures) | 3.1.6 | `brew install cosign` |

Homebrew checks each bottle's SHA-256 itself, but installs the current formula, so compare `<tool> --version` with the table; triage prints the version it ran and flags a different major version. Never install any of these with `curl … | sh`.

### Betterleaks

The release's `checksums.txt` is signed with Sigstore by the project's release workflow. Shown for macOS on Apple silicon; use `linux_x64` or `darwin_x64` in the archive name for other machines.

```bash
VERSION=1.10.1 PLATFORM=darwin_arm64
dir=$(mktemp -d) && cd "$dir"
gh release download "v$VERSION" --repo betterleaks/betterleaks \
  --pattern "betterleaks_${VERSION}_${PLATFORM}.tar.gz" --pattern checksums.txt --pattern checksums.txt.sigstore.json
cosign verify-blob --bundle checksums.txt.sigstore.json \
  --certificate-identity "https://github.com/betterleaks/betterleaks/.github/workflows/release.yml@refs/tags/v$VERSION" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com checksums.txt
shasum -a 256 --ignore-missing -c checksums.txt
tar -xzf "betterleaks_${VERSION}_${PLATFORM}.tar.gz" betterleaks
install -m 0755 betterleaks ~/.local/bin/betterleaks
```

### Opengrep

Each binary carries a Sigstore signature and certificate from Opengrep's release workflow, which proves who built it but not which release it is, so the bytes are also checked against the SHA-256 GitHub records for the release asset. For macOS on Apple silicon that digest is `0beb60121c3f1702c0aee34c0a7ca02599902f16676f54e4a95f317838f19bdd`; the other platforms' (`opengrep_linux_x86`, `opengrep_linux_aarch64`, `opengrep_osx_x86`) come from the same API call.

```bash
VERSION=2.1.0 ASSET=opengrep_osx_arm64
dir=$(mktemp -d) && cd "$dir"
gh release download "v$VERSION" --repo opengrep/opengrep --pattern "$ASSET" --pattern "$ASSET.sig" --pattern "$ASSET.cert"
gh api "repos/opengrep/opengrep/releases/tags/v$VERSION" --jq ".assets[] | select(.name==\"$ASSET\") | .digest"
shasum -a 256 "$ASSET"
cosign verify-blob --certificate "$ASSET.cert" --signature "$ASSET.sig" \
  --certificate-identity https://github.com/opengrep/opengrep/.github/workflows/rolling-release.yml@refs/heads/main \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com "$ASSET"
install -m 0755 "$ASSET" ~/.local/bin/opengrep
```

Compare the two digests by eye before the last step.

Neither Betterleaks nor Opengrep publishes GitHub build attestations (`gh attestation verify` finds none for these releases), so the Sigstore checks above are the strongest available. Upgrade on purpose: pick a release at least 14 days old, repeat the checks, then update the tested version in `scripts/triage.ts` and here.

## Design choices

- One changed-line filter, in the script and unit tested, for every tool. reviewdog's `-filter-mode=added` does the same from the same `git diff`; using it when installed would give two code paths that can disagree, and its output would have to be parsed back to group by tool and severity. It is not used.
- Secrets are read from the branch's commits rather than its tree: a secret committed and then deleted is still in the history a push publishes.
- Low-severity findings are capped at eight per lane on screen; `.triage/report.md` has them all.

## Optional add-ons

Not wired into the script:

- [difftastic](https://difftastic.wilfred.me.uk/) (`brew install difftastic`, then `git -c diff.external=difft diff origin/main...`) reads a large diff by syntax rather than by line.
- `/security-review` in Claude Code reviews the pending changes for security issues; it uses model credits and is a judgement, not a scan.
- Paid or credit-consuming review services (CodeRabbit and the like) are deliberately not wired in.

## Pilot

Run on the squash commits of three merged PRs, each against its parent, with dependencies installed.

| PR | Findings before tuning | Final findings | Classification | Tuned |
|---|---|---|---|---|
| #42 upload, 3,303 lines | 6: 3 security, 1 secret, 2 dead code | 3 medium | the upload route's `skipAuth` (deliberate: the route checks its bearer capability), `/api/imports` added to the self-guarded prefixes and the matcher skipping the upload path: true positives a reviewer should confirm. Before tuning: `PASCAL_ADMIN_PASSWORD = 'secret'` in a test (false positive), and an unused upload entry point plus nine unused exports (false positives: knip ran without `node_modules`) | placeholder allowlist for test files; knip skips itself without `node_modules` |
| #43 queue, 6,091 lines | 10 low | 3 low | the queue and worker `index.ts` files reachable from no package entry (true positives: phase 3 was wired up in a later PR); `cannedReport` exported but only used in its own file (true, a nit). Before tuning, 12 unused exports re-exported by those two indexes showed as 7 more lines (noise) | unused exports under an unused index folded into its line |
| #47 docs, 77 lines | 0 | 0 | nothing to report | none |

With the tuning done, the two import PRs merged after this pilot started gave little: #49 MCP tools (1,603 lines) nothing, and #48 worker wiring (1,022 lines) one low line, five constants in `apps/editor/lib/import-worker.ts` exported but used only in that file (true, a nit).

Also checked: the dependency lane on #30 (4 packages changed) and on the upstream dependency bump `c38cecb0` (189 changed) found no advisory, while `--full` on the current tree reports the known `semver` ReDoS advisory (GHSA-rfgr-cjwv-66j6) for its three locked versions, once each with both tools agreeing, and lists the nine git dependencies. Gitleaks and Semgrep CE gave the same results as Betterleaks and Opengrep on #42. In a throwaway repository, a token-shaped value in a test file and one behind `gitleaks:allow` were both reported, while the placeholder was not, and no secret text reached `.triage/`.
