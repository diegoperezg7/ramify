import { execFile, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { EDITORS, launchBin } from './catalog.ts'
import { windowsAppPath } from './tools.ts'
import type { BaseSync, BranchHealth, Commit, CommitDetail, Created, CreateRequest, Detail, FileChange, Health, PullRequest, RepoInfo, ReviewChecks, ReviewOutcome, State, Timeline, TimelineBranch, TimelineCommit, Worktree } from './types.ts'

const MAX_COMMITS = 300
/** Branches without a worktree drawn in the graph (worktree branches are always drawn). */
const MAX_LOCAL_BRANCHES = 30
const MAX_DIFF = 400_000
/** Ignored files changed this recently (a build, a signed package) keep a merged worktree from being tidied away. */
export const RECENT_IGNORED_MS = 24 * 60 * 60 * 1000

/** Why tidying a worktree up on its own would lose work: a process working in it, or ignored files it just made. */
export type KeepReason = { kind: 'process'; what: string } | { kind: 'files'; what: string }
export const IDES = ['xcode', 'cursor', 'code', 'zed', 'idea', 'Finder']

/** Short ids the ramify script knows, by editor name in the catalog. Other editors are opened by app name. */
export const IDE_IDS: Record<string, string> = { Xcode: 'xcode', Cursor: 'cursor', 'VS Code': 'code', Zed: 'zed', 'IntelliJ IDEA': 'idea' }

/** An editor Ramify can open: a short id, Finder, or any editor of the catalog by name. */
export function knownIde(ide: string): boolean {
  return IDES.includes(ide) || EDITORS.some((e) => e.name === ide)
}

/** Editors installed here as the ids "Open in" uses, the preferred one first, then Finder / Explorer. */
export function idesFor(installed: string[], preferred?: string): string[] {
  const order = ['Cursor', 'VS Code', 'Windsurf', 'Zed', 'Antigravity', 'Kiro', 'Trae', ...EDITORS.map((e) => e.name)]
  const ids = [...new Set(order)].filter((n) => installed.includes(n)).map((n) => IDE_IDS[n] ?? n)
  const first = preferred && ids.includes(preferred) ? [preferred] : []
  return [...new Set([...first, ...ids]), 'Finder']
}

export class EngineError extends Error {}

const WIN = process.platform === 'win32'

/**
 * Git settings that let a repository's own config run programs: off for every git Ramify runs on its own.
 * A folder can come from an agent's working directory or a ramify:// link, so its .git/config is not trusted.
 * core.fsmonitor runs a command on status/diff and hooks run on merge/checkout. External diff drivers and
 * textconv are turned off per call (--no-ext-diff --no-textconv). Passed through the environment (GIT_CONFIG_COUNT, git 2.31+), so the ramify script and its children get it too.
 */
export function hardenedGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env }
  let n = Number(out.GIT_CONFIG_COUNT) || 0
  for (const [k, v] of [['core.fsmonitor', 'false'], ['core.hooksPath', WIN ? 'NUL' : '/dev/null']] as const) {
    out[`GIT_CONFIG_KEY_${n}`] = k
    out[`GIT_CONFIG_VALUE_${n}`] = v
    n++
  }
  out.GIT_CONFIG_COUNT = String(n)
  return out
}

/**
 * Settings in a folder's own .git/config that make git run programs and that Ramify cannot switch off
 * for every command (filters run on status, textconv and drivers on diff…). Read as text: nothing runs.
 * Returns the offending keys, empty when the folder looks safe.
 */
export function riskyGitConfig(dir: string): string[] {
  let gitDir = join(dir, '.git')
  try {
    const head = readFileSync(gitDir, 'utf8') // a worktree's .git is a file pointing at its git dir
    const m = /^gitdir:\s*(.+)$/m.exec(head)
    if (m) gitDir = resolve(dir, m[1].trim())
  } catch { /* a folder, or no .git */ }
  let text = ''
  for (const f of [join(gitDir, 'config'), join(gitDir, '..', '..', 'config')]) {
    try { text += `\n${readFileSync(f, 'utf8')}` } catch { /* not there */ }
  }
  const found = new Set<string>()
  let section = ''
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    const sec = /^\[\s*([\w.-]+)/.exec(line)
    // [filter "x"] and the older [filter.x] are the same section: judge by its first part.
    if (sec) { section = sec[1].toLowerCase().split('.')[0]; continue }
    const key = /^([\w-]+)\s*=/.exec(line)?.[1]?.toLowerCase()
    if (!key) continue
    if (section === 'filter' || (section === 'diff' && ['textconv', 'command'].includes(key)) || (section === 'merge' && key === 'driver')
      || (section === 'core' && ['fsmonitor', 'sshcommand', 'pager', 'editor', 'hookspath', 'askpass', 'gitproxy'].includes(key))
      // Run or redirected on fetch and push: a credential helper or proxy program, the remote's own pack programs,
      // a URL rewritten elsewhere, transports (ext::) allowed that run commands.
      || (section === 'credential' && key === 'helper') || (section === 'remote' && ['uploadpack', 'receivepack'].includes(key))
      || (section === 'url' && ['insteadof', 'pushinsteadof'].includes(key)) || (section === 'protocol' && key === 'allow')
      // An included file is not read here, so it could hold any of these; signing runs gpg.program on every commit.
      || ((section === 'include' || section === 'includeif') && key === 'path') || (section === 'gpg' && key === 'program')) found.add(`${section}.${key}`)
  }
  return [...found]
}

/**
 * One spelling per folder. Windows: long names (not RUNNER~1), forward slashes as git prints them.
 * Elsewhere paths are already canonical.
 */
export function normPath(p: string): string {
  if (!WIN) return p
  let long = p
  try { long = realpathSync.native(p) } catch { /* missing: keep as given */ }
  return long.replace(/\\/g, '/')
}

export function samePath(a: string, b: string): boolean {
  return WIN ? normPath(a).toLowerCase() === normPath(b).toLowerCase() : a === b
}

/**
 * Windows: the ramify script runs in the bash that ships with Git for Windows
 * (not WSL's C:\Windows\System32\bash.exe, which sees a different filesystem).
 */
export function gitBash(env: NodeJS.ProcessEnv = process.env): string {
  if (env.RAMIFY_BASH && existsSync(env.RAMIFY_BASH)) return env.RAMIFY_BASH
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs')].filter(Boolean) as string[]
  for (const root of roots) {
    const p = join(root, 'Git', 'bin', 'bash.exe')
    if (existsSync(p)) return p
  }
  // git.exe lives in <Git>\cmd: its bash is in <Git>\bin.
  for (const dir of (env.PATH ?? env.Path ?? '').split(';')) {
    if (existsSync(join(dir, 'git.exe'))) {
      const p = resolve(dir, '..', 'bin', 'bash.exe')
      if (existsSync(p)) return p
    }
  }
  return 'bash.exe'
}

export interface EngineOptions {
  /** Path to the ramify script. */
  bin: string
  /** Environment for every child process (PATH, RAMIFY_ROOT...). */
  env?: NodeJS.ProcessEnv
  /**
   * Agents running right now, by worktree path, from a host that watches processes itself (the desktop app).
   * The script only sees an agent by its process name, which misses agents that run on node or python.
   */
  running?: () => Map<string, string[]>
  /**
   * Agents open but idle at their prompt, by worktree path: the script sees their process and would call
   * them running, so they are taken out (unless another session of the same agent is at work there).
   */
  paused?: () => Map<string, string[]>
  /**
   * Pull requests of a repository from a host that reads them itself (the desktop app, with the user's token).
   * Without it, the gh CLI. Used to tell a squash-merged branch apart from one with work left.
   */
  pullRequests?: (repo: string) => Promise<PullRequest[]>
}

interface RunResult { code: number; stdout: string; stderr: string }

/** How often the base is fetched from its remote while Ramify looks at a repository. */
export const FETCH_EVERY_MS = 5 * 60 * 1000
/** A fetch that hangs (no network, a server that does not answer) gives up after this. */
const FETCH_TIMEOUT_MS = 30_000

export class Engine {
  private bin: string
  private env: NodeJS.ProcessEnv
  private runningAgents?: () => Map<string, string[]>
  private pausedAgents?: () => Map<string, string[]>
  private hostPullRequests?: (repo: string) => Promise<PullRequest[]>
  private fetchedAt = new Map<string, number>()
  private prCache = new Map<string, { at: number; prs: Promise<PullRequest[]> }>()

  constructor(opts: EngineOptions) {
    this.bin = opts.bin
    this.runningAgents = opts.running
    this.pausedAgents = opts.paused
    this.hostPullRequests = opts.pullRequests
    this.env = hardenedGitEnv({ ...process.env, ...opts.env, NO_COLOR: '1' })
  }

  // --- process helpers -------------------------------------------------------

  private run(cmd: string, args: string[], cwd?: string, timeout = 0): Promise<RunResult> {
    return new Promise((resolve) => {
      // GIT_TERMINAL_PROMPT=0: a remote asking for a password fails instead of waiting on a terminal nobody sees.
      execFile(cmd, args, { cwd, env: { ...this.env, GIT_TERMINAL_PROMPT: '0' }, timeout, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0
        resolve({ code, stdout: String(stdout), stderr: String(stderr) })
      })
    })
  }

  /** Run the ramify script (through Git Bash on Windows). */
  private runBin(args: string[], cwd?: string): Promise<RunResult> {
    return WIN ? this.run(gitBash(this.env), [this.bin.replace(/\\/g, '/'), ...args], cwd) : this.run(this.bin, args, cwd)
  }

  private async mustBin(args: string[], cwd?: string): Promise<string> {
    const r = await this.runBin(args, cwd)
    if (r.code !== 0) throw new EngineError((r.stderr || r.stdout).trim().replace(/^ramify: /, '') || 'ramify failed')
    return r.stdout
  }

  private async must(cmd: string, args: string[], cwd?: string): Promise<string> {
    const r = await this.run(cmd, args, cwd)
    if (r.code !== 0) throw new EngineError((r.stderr || r.stdout).trim().replace(/^ramify: /, '') || `${cmd} failed`)
    return r.stdout
  }

  private async git(repo: string, ...args: string[]): Promise<string> {
    return (await this.run('git', ['-C', repo, ...args])).stdout
  }

  // --- repositories ----------------------------------------------------------

  /** Main checkout of the repository that contains `dir`, or null. */
  async mainCheckout(dir: string): Promise<string | null> {
    // No --path-format=absolute: it needs git 2.31+.
    const r = await this.run('git', ['-C', dir, 'rev-parse', '--git-common-dir'])
    if (r.code !== 0) return null
    let common: string
    try { common = normPath(realpathSync(resolve(dir, r.stdout.trim()))) } catch { return null }
    const bare = (await this.run('git', ['-C', common, 'rev-parse', '--is-bare-repository'])).stdout.trim() === 'true'
    if (!bare) return basename(common) === '.git' ? normPath(resolve(common, '..')) : null
    // Bare repository with worktrees: the first non-bare worktree acts as the main checkout.
    const first = (await this.list(common)).find((w) => !w.bare)
    return first ? first.path : null
  }

  /** Light worktree list straight from git (no process scan), for validation and lookups. */
  async list(repo: string): Promise<{ path: string; branch: string; bare: boolean }[]> {
    const out = await this.git(repo, 'worktree', 'list', '--porcelain')
    const res: { path: string; branch: string; bare: boolean }[] = []
    let cur: { path: string; branch: string; bare: boolean } | null = null
    for (const line of `${out}\n`.split('\n')) {
      if (line.startsWith('worktree ')) cur = { path: line.slice(9), branch: '', bare: false }
      else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7).replace('refs/heads/', '')
      else if (cur && line === 'bare') cur.bare = true
      else if (!line && cur) { res.push(cur); cur = null }
    }
    return res
  }

  /** Repositories that already have ramify worktrees, found through their .worktree.env files. */
  discover(): string[] {
    const root = this.env.RAMIFY_ROOT || join(homedir(), '.worktrees')
    const found = new Set<string>()
    if (!existsSync(root)) return []
    for (const repo of safeReaddir(root)) {
      for (const wt of safeReaddir(join(root, repo))) {
        const env = join(root, repo, wt, '.worktree.env')
        if (!existsSync(env)) continue
        const main = /^WT_MAIN=(.*)$/m.exec(readFileSync(env, 'utf8'))?.[1]
        if (main && existsSync(main)) found.add(main)
      }
    }
    return [...found]
  }

  async repoInfo(path: string): Promise<RepoInfo> {
    const list = await this.list(path)
    return { path, name: basename(path), worktrees: list.filter((w) => !w.bare && w.path !== path).length }
  }

  // --- reads -----------------------------------------------------------------

  async worktrees(repo: string): Promise<Worktree[]> {
    const list = JSON.parse(await this.mustBin(['ls', '--json'], repo)) as Worktree[]
    const live = this.runningAgents?.()
    const paused = this.pausedAgents?.()
    for (const w of list) {
      const busy = live?.get(normPath(w.path)) ?? []
      const idle = paused?.get(normPath(w.path)) ?? []
      w.running = [...new Set([...w.running, ...busy])].filter((a) => busy.includes(a) || !idle.includes(a))
    }
    // A worktree made without `-a` has no agent of its own: show the one working in it right now,
    // or an agent seen at work there reads as "no agent".
    for (const w of list) if (!w.main && !w.agent && w.running.length) w.agent = w.running[0]
    return list
  }

  /**
   * The branch work goes into, as the ramify script picks it (default_branch): what origin/HEAD points at, else
   * main, master, trunk or develop. Not the branch the main checkout happens to be on. Empty when there is none.
   */
  async defaultBranch(repo: string): Promise<string> {
    const r = await this.run('git', ['-C', repo, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
    if (r.code === 0 && r.stdout.trim()) return r.stdout.trim().replace(/^origin\//, '')
    for (const b of ['main', 'master', 'trunk', 'develop']) {
      if ((await this.run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', `refs/heads/${b}`])).code === 0) return b
    }
    return ''
  }

  /** The default branch, or the main checkout's own branch in a repository without one (as `ramify ls`). */
  private async base(repo: string): Promise<string> {
    return (await this.defaultBranch(repo)) || (await this.git(repo, 'branch', '--show-current')).trim() || 'HEAD'
  }

  /** Merging and updating the base happen in the main checkout: it has to be on the base, or they would land on another branch. */
  private async onBase(repo: string, base: string): Promise<void> {
    const current = (await this.git(repo, 'branch', '--show-current')).trim()
    if (current !== base) throw new EngineError(`the main checkout is on ${current || 'a detached HEAD'}, not on ${base}: switch it to ${base} first, nothing was changed`)
  }

  // --- the base against GitHub ----------------------------------------------------

  /**
   * Fetch origin, at most once every FETCH_EVERY_MS unless `now`. Without it the base is compared as it was the
   * last time someone fetched: a main days behind GitHub, and every branch looks further ahead than it is.
   * Offline or without access it just stays as it was. Returns whether the fetch went through.
   */
  async fetchOrigin(repo: string, now = false): Promise<boolean> {
    // credential.helper is not switched off here: an empty value would also drop the user's own helper (gh, the
    // keychain) and every private repository would stop fetching. riskyGitConfig names a repository that sets one.
    if (!now && Date.now() - (this.fetchedAt.get(repo) ?? 0) < FETCH_EVERY_MS) return false
    if (!(await this.git(repo, 'remote')).split('\n').includes('origin')) return false
    this.fetchedAt.set(repo, Date.now())
    return (await this.run('git', ['-C', repo, 'fetch', '--quiet', '--prune', 'origin'], undefined, FETCH_TIMEOUT_MS)).code === 0
  }

  /** The remote branch the base tracks (origin/main), or null. */
  private async upstreamOf(repo: string, base: string): Promise<string | null> {
    if (base === 'HEAD') return null
    const r = await this.run('git', ['-C', repo, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', `${base}@{upstream}`])
    return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null
  }

  /** The base against its remote branch, as of the last fetch. Null when it tracks none. */
  async baseSync(repo: string, base?: string): Promise<BaseSync | null> {
    base ??= await this.base(repo)
    const upstream = await this.upstreamOf(repo, base)
    if (!upstream) return null
    const [behind, ahead] = (await this.git(repo, 'rev-list', '--left-right', '--count', `${upstream}...${base}`)).trim().split(/\s+/).map(Number)
    return { upstream, behind: behind || 0, ahead: ahead || 0 }
  }

  /**
   * Bring the base up to its remote branch, fast-forward only: a base with commits of its own, or local
   * changes in the way, is left as it was.
   */
  async updateBase(repo: string): Promise<string> {
    const base = await this.base(repo)
    await this.onBase(repo, base)
    await this.fetchOrigin(repo, true)
    const sync = await this.baseSync(repo, base)
    if (!sync) throw new EngineError(`${base} tracks no remote branch`)
    if (!sync.behind) return `${base} is up to date with ${sync.upstream}`
    if (sync.ahead) throw new EngineError(`${base} has ${sync.ahead} commit(s) that are not on ${sync.upstream} and ${sync.behind} there it does not have: they went different ways, nothing was changed`)
    const r = await this.run('git', ['-C', repo, 'merge', '--ff-only', '--quiet', sync.upstream])
    if (r.code !== 0) throw new EngineError(`${base} could not be brought up to ${sync.upstream}, nothing was changed:\n${(r.stderr || r.stdout).trim()}`)
    return `${base} ← ${sync.upstream} (${sync.behind} commit(s))`
  }

  /** Pull requests, from the host when it reads them itself, else through gh. Cached a minute per repository. */
  private prsOf(repo: string, fresh = false): Promise<PullRequest[]> {
    const hit = this.prCache.get(repo)
    if (!fresh && hit && Date.now() - hit.at < 60_000) return hit.prs
    const prs = (this.hostPullRequests ? this.hostPullRequests(repo) : this.pullRequests(repo)).catch(() => [] as PullRequest[])
    this.prCache.set(repo, { at: Date.now(), prs })
    return prs
  }

  /**
   * The commit of `branch` that a merged pull request had as its head, when that is still the branch's tip:
   * the branch went in whole, squashed, so nothing on it would be lost. Null otherwise.
   */
  private async squashedTip(repo: string, branch: string): Promise<string | null> {
    const tip = (await this.git(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`)).trim()
    if (!tip) return null
    const prs = await this.prsOf(repo)
    return prs.some((p) => p.branch === branch && p.state === 'MERGED' && p.head === tip) ? tip : null
  }

  async state(repo: string): Promise<State> {
    const [wts, base] = await Promise.all([this.worktrees(repo), this.base(repo)])
    // Local branches too, not only the ones with a worktree: any repository shows its branches side by side.
    // The most recently committed ones only, so a repository with hundreds of branches stays fast on every refresh.
    const local = (await this.git(repo, 'for-each-ref', '--sort=-committerdate', `--count=${MAX_LOCAL_BRANCHES}`, '--format=%(refname:short)', 'refs/heads')).split('\n').filter(Boolean)
    const branches = [...new Set([...wts.map((w) => w.branch).filter(Boolean), ...local])]
    const owner = new Map<string, string>()
    const own = async (names: string[]) => {
      const found = await Promise.all(names.map(async (b) => [b, (await this.git(repo, 'rev-list', `${base}..${b}`)).split('\n').filter(Boolean)] as const))
      for (const [b, hashes] of found) for (const h of hashes) if (!owner.has(h)) owner.set(h, b)
    }
    // A worktree's branch owns its commits first; other branches take only the commits left.
    const wtBranches = wts.filter((w) => !w.main && w.branch).map((w) => w.branch)
    await own(wtBranches)
    await own(local.filter((b) => b !== base && !wtBranches.includes(b)))
    const commits: Commit[] = []
    if (branches.length) {
      const log = await this.git(repo, 'log', '--date-order', `-n${MAX_COMMITS}`,
        '--format=%H%x1f%P%x1f%s%x1f%an%x1f%ct%x1f%D%x1e', ...branches, '--')
      for (const rec of log.split('\x1e')) {
        const line = rec.replace(/^\n+|\n+$/g, '')
        if (!line) continue
        const [hash, parents, subject, author, ct, refs] = line.split('\x1f')
        commits.push({
          hash, subject, author, time: Number(ct), owner: owner.get(hash) ?? null,
          parents: parents.split(' ').filter(Boolean),
          refs: refs.split(',').map((r) => r.trim()).filter(Boolean),
        })
      }
    }
    return { repo: basename(repo), main: repo, base, worktrees: wts, commits, now: Math.floor(Date.now() / 1000) }
  }

  /** Validate that `path` is a worktree of `repo` (one `git worktree list`, no process scan). */
  private async find(repo: string, path: string): Promise<{ path: string; branch: string; main: boolean }> {
    const wt = (await this.list(repo)).find((w) => samePath(w.path, path) && !w.bare)
    if (!wt) throw new EngineError('unknown worktree')
    return { path: wt.path, branch: wt.branch, main: samePath(wt.path, repo) }
  }

  private async mergeBase(repo: string, path: string, wt: { main: boolean }): Promise<string> {
    if (wt.main) return 'HEAD'
    return (await this.git(path, 'merge-base', await this.base(repo), 'HEAD')).trim() || 'HEAD'
  }

  async worktree(repo: string, path: string): Promise<Detail> {
    const wt = await this.find(repo, path)
    const base = await this.base(repo)
    const head = (await this.git(wt.path, 'rev-parse', '--verify', 'HEAD')).trim()
    const mb = await this.mergeBase(repo, path, wt)
    const baseRef = base === 'HEAD' ? '' : `refs/heads/${base}`
    const readBase = async () => baseRef ? (await this.git(wt.path, 'rev-parse', '--verify', `${baseRef}^{commit}`)).trim() : ''
    const baseHead = !wt.main ? await readBase() : ''
    const commits: Detail['commits'] = []
    const log = !wt.main && baseHead && head
      ? await this.run('git', ['-C', wt.path, 'log', `${baseHead}..${head}`, '--format=%H%x1f%s%x1f%ct', '--'])
      : null
    if (log?.code === 0) {
      for (const line of log.stdout.split('\n')) {
        if (!line) continue
        const [hash, subject, t] = line.split('\x1f')
        commits.push({ hash, subject, time: Number(t) })
      }
    }
    // -z everywhere: paths with spaces, accents or renames come through verbatim.
    const files = new Map<string, FileChange>()
    const numstat = (await this.git(path, 'diff', '--no-ext-diff', '--no-textconv', '-z', '--numstat', mb, '--')).split('\0')
    for (let i = 0; i < numstat.length; i++) {
      const rec = numstat[i]
      if (!rec) continue
      const [add, del, name] = rec.split('\t')
      let file = name
      if (name === '') { i += 2; file = numstat[i] } // rename: "add\tdel\t" then old\0new\0
      if (file) files.set(file, { file, status: 'M', add, del, uncommitted: false })
    }
    const nameStatus = (await this.git(path, 'diff', '--no-ext-diff', '--no-textconv', '-z', '--name-status', mb, '--')).split('\0')
    for (let i = 0; i < nameStatus.length; i++) {
      const st = nameStatus[i]
      if (!st) continue
      let file = nameStatus[++i]
      const previousFile = st[0] === 'R' ? file : undefined
      if (st[0] === 'R' || st[0] === 'C') file = nameStatus[++i]
      if (!file) continue
      const f = files.get(file) ?? { file, status: 'M', add: '0', del: '0', uncommitted: false }
      f.status = st[0]
      if (previousFile) f.previousFile = previousFile
      files.set(file, f)
    }
    // Don't trust settings that hide untracked/submodule changes. Optional locks stay off for this snapshot.
    const porcelain = await this.run('git', ['-C', wt.path, '--no-optional-locks', 'status', '-z',
      '--porcelain', '--untracked-files=normal', '--ignore-submodules=none'])
    const status = porcelain.stdout.split('\0')
    const pending = new Set<string>()
    for (let i = 0; i < status.length; i++) {
      const rec = status[i]
      if (!rec) continue
      const code = rec.slice(0, 2)
      const file = rec.slice(3)
      pending.add(file)
      if (code[0] === 'R' || code[0] === 'C') i++ // the original path follows
      if (code === '??') files.set(file, { file, status: '?', add: '', del: '', uncommitted: true })
    }
    for (const f of files.values()) f.uncommitted = pending.has(f.file)
    const [after, branchAfter, baseAfter, shallow] = await Promise.all([
      this.git(wt.path, 'rev-parse', '--verify', 'HEAD'),
      this.git(wt.path, 'symbolic-ref', '--quiet', 'HEAD'),
      log?.code === 0 ? readBase() : '',
      log?.code === 0 ? this.git(wt.path, 'rev-parse', '--is-shallow-repository') : '',
    ])
    const stable = head && head === after.trim() && branchAfter.trim() === `refs/heads/${wt.branch}`
    const localBase = stable && base !== wt.branch && log?.code === 0 && baseHead === baseAfter && shallow.trim() === 'false'
      ? { branch: base, head: baseHead, ahead: commits.length }
      : undefined
    return { path, branch: wt.branch, ...(stable ? { head } : {}),
      ...(porcelain.code === 0 ? { hasLocalChanges: pending.size > 0 } : {}),
      ...(localBase ? { localBase } : {}), mergeBase: mb, commits, files: [...files.values()].sort((a, b) => a.file.localeCompare(b.file)) }
  }

  /** CI for the exact local snapshot; only on demand, via the user's existing GitHub CLI. */
  async reviewChecks(repo: string, path: string, head: string): Promise<ReviewChecks> {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) return { status: 'unavailable' }
    const wt = await this.find(repo, path)
    const current = async () => (await this.git(wt.path, 'rev-parse', '--verify', 'HEAD')).trim()
    if (await current() !== head) return { status: 'stale' }
    const remote = (await this.git(repo, 'config', '--get', 'remote.origin.url')).trim()
    const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(remote)
    if (!match || match[2] === '.' || match[2] === '..') return { status: 'unavailable' }
    const answer = await this.run('gh', ['api', '--hostname', 'github.com',
      `repos/${match[1]}/${match[2]}/actions/runs?head_sha=${head}&per_page=30`], repo, 8_000)
    if (await current() !== head) return { status: 'stale' }
    if (answer.code !== 0) return { status: 'unavailable' }
    try {
      const body = JSON.parse(answer.stdout)
      if (!Array.isArray(body?.workflow_runs)) return { status: 'unavailable' }
      const runs: Extract<ReviewChecks, { status: 'ok' }>['runs'] = []
      const seen = new Set<number>()
      for (const run of body.workflow_runs.slice(0, 30)) {
        if (run?.head_sha !== head || !Number.isSafeInteger(run.id) || typeof run.name !== 'string' || seen.has(run.id)) continue
        seen.add(run.id)
        const outcome: ReviewOutcome = run.status === 'completed'
          ? run.conclusion === 'success' ? 'reviewPassed' : run.conclusion === 'failure' || run.conclusion === 'timed_out' ? 'reviewFailedRun' : 'reviewOtherRun'
          : ['queued', 'in_progress', 'requested', 'waiting', 'pending'].includes(run.status) ? 'reviewPendingRun' : 'reviewOtherRun'
        runs.push({ id: run.id, name: run.name.slice(0, 120), outcome })
      }
      return { status: 'ok', runs }
    } catch { return { status: 'unavailable' } }
  }

  async diff(repo: string, path: string, file: string): Promise<string> {
    const wt = await this.find(repo, path)
    const mb = await this.mergeBase(repo, path, wt)
    // A file name, not a pattern: [ab].txt or :memo.txt mean that one file.
    const literal = `:(literal)${file}`
    const untracked = (await this.git(path, 'ls-files', '--others', '--exclude-standard', '--', literal)).trim()
    const out = untracked
      ? (await this.run('git', ['-C', path, 'diff', '--no-ext-diff', '--no-textconv', '--no-index', '--', '/dev/null', file])).stdout
      : await this.git(path, 'diff', '--no-ext-diff', '--no-textconv', mb, '--', literal)
    return out.slice(0, MAX_DIFF)
  }

  /** A commit id from the UI, checked to be a commit of this repository: its full hash and parents. */
  private async commitRef(repo: string, hash: string): Promise<{ hash: string; parents: string[] }> {
    if (!/^[0-9a-f]{4,64}$/i.test(hash)) throw new EngineError('invalid commit')
    const line = (await this.run('git', ['-C', repo, 'rev-list', '--parents', '-n', '1', `${hash}^{commit}`, '--'])).stdout.trim()
    if (!line) throw new EngineError('unknown commit')
    const [full, ...parents] = line.split(' ')
    return { hash: full, parents }
  }

  /** What diff-tree compares for a commit: its first parent (a merge shows what it brought in), or nothing (the first commit). */
  private static treeRange(c: { hash: string; parents: string[] }): string[] {
    return c.parents.length ? [c.parents[0], c.hash] : ['--root', c.hash]
  }

  async commit(repo: string, hash: string): Promise<CommitDetail> {
    const c = await this.commitRef(repo, hash)
    const [author, ct, subject, ...body] = (await this.git(repo, 'show', '-s', '--format=%an%x1f%ct%x1f%s%x1f%b', c.hash, '--')).split('\x1f')
    const range = Engine.treeRange(c)
    const files = new Map<string, FileChange>()
    // -z: paths with spaces, accents or renames come through verbatim.
    const numstat = (await this.git(repo, 'diff-tree', '-r', '-z', '-M', '--no-commit-id', '--numstat', ...range, '--')).split('\0')
    for (let i = 0; i < numstat.length; i++) {
      const rec = numstat[i]
      if (!rec) continue
      const [add, del, name] = rec.split('\t')
      let file = name
      if (name === '') { i += 2; file = numstat[i] } // rename: "add\tdel\t" then old\0new\0
      if (file) files.set(file, { file, status: 'M', add, del, uncommitted: false })
    }
    const nameStatus = (await this.git(repo, 'diff-tree', '-r', '-z', '-M', '--no-commit-id', '--name-status', ...range, '--')).split('\0')
    for (let i = 0; i < nameStatus.length; i++) {
      const st = nameStatus[i]
      if (!st) continue
      let file = nameStatus[++i]
      if (st[0] === 'R' || st[0] === 'C') file = nameStatus[++i]
      const f = file && files.get(file)
      if (f) f.status = st[0]
    }
    return {
      hash: c.hash, parents: c.parents, author, time: Number(ct), subject, body: body.join('\x1f').trim(),
      files: [...files.values()].sort((a, b) => a.file.localeCompare(b.file)),
    }
  }

  async commitDiff(repo: string, hash: string, file: string): Promise<string> {
    const c = await this.commitRef(repo, hash)
    const out = await this.git(repo, 'diff-tree', '-p', '-M', '--no-commit-id', '--no-ext-diff', '--no-textconv', ...Engine.treeRange(c), '--', `:(literal)${file}`)
    return out.slice(0, MAX_DIFF)
  }

  // --- actions ---------------------------------------------------------------

  async openIde(repo: string, path: string, ide: string): Promise<string> {
    await this.find(repo, path)
    if (!knownIde(ide)) throw new EngineError('unknown IDE')
    if (ide === 'Finder') {
      // explorer.exe exits with 1 even when it opened the folder.
      if (WIN) await this.run('explorer.exe', [path.replace(/\//g, '\\')])
      else await this.must(process.platform === 'darwin' ? 'open' : 'xdg-open', [path])
    } else if (WIN && !IDES.includes(ide)) {
      // Editors without a command of their own: start their executable with the folder.
      const spec = EDITORS.find((e) => e.name === ide)
      const exe = spec && windowsAppPath(spec, this.env)
      if (!exe) throw new EngineError(`${ide} is not installed`)
      spawn(exe, [path.replace(/\//g, '\\')], { detached: true, stdio: 'ignore' }).unref()
    } else await this.mustBin(['open', path, '-i', ide], repo)
    return 'ok'
  }

  async remove(repo: string, path: string, force: boolean): Promise<string> {
    const wt = await this.find(repo, path)
    if (wt.main) throw new EngineError('that is the main checkout')
    // Squashed on GitHub: the script cannot see that from git, so it is told the commit the pull request went in at.
    const inBase = async () => (await this.run('git', ['-C', repo, 'merge-base', '--is-ancestor', wt.branch, await this.base(repo)])).code === 0
    const squashed = !force && wt.branch && !(await inBase()) ? await this.squashedTip(repo, wt.branch) : null
    const r = await this.runBin(['rm', path, ...(force ? ['--force'] : squashed ? ['--squashed', squashed] : [])], repo)
    const msg = (r.stderr || r.stdout).trim()
    if (r.code !== 0) throw new EngineError(msg.replace(/^ramify: /, ''))
    return msg
  }

  /**
   * Why removing this worktree without asking would lose work, or null when it can go. `git status` (all that
   * `remove` checks) sees neither a process running in it (a build, a dev server) nor the files git ignores, so a
   * build output or a signed package made there in the last day would go with it. Only for tidying up on its own:
   * removing by hand stays the user's call. Windows has no lsof and no find -mmin: nothing is kept there.
   */
  async keepReason(path: string): Promise<KeepReason | null> {
    if (WIN) return null
    const inside = (p: string) => p === path || p.startsWith(path + '/')
    const lsof = await this.run('lsof', ['-d', 'cwd', '-Fpcn'])
    let pid = 0
    let command = ''
    for (const line of lsof.stdout.split('\n')) {
      if (line[0] === 'p') pid = Number(line.slice(1))
      else if (line[0] === 'c') command = line.slice(1)
      else if (line[0] === 'n' && pid !== process.pid && inside(line.slice(1))) return { kind: 'process', what: command || String(pid) }
    }
    // Ignored folders come as one entry each (--directory), so a whole target/ or node_modules/ is one path.
    const ignored = (await this.git(path, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'))
      .split('\0').filter((f) => f && f !== '.worktree.env') // ramify's own, rewritten on every open
    if (!ignored.length) return null
    const minutes = String(-Math.ceil(RECENT_IGNORED_MS / 60_000))
    const found = await this.run('find', [...ignored.map((f) => join(path, f)), '-type', 'f', '-mmin', minutes, '-print', '-quit'])
    const hit = found.stdout.trim()
    return hit ? { kind: 'files', what: hit.slice(path.length + 1) } : null
  }

  /**
   * Bring a branch into the base, all the way to GitHub. The base first catches up with its remote branch
   * (fast-forward only). A branch with an open pull request is merged there, squashed, its remote branch
   * deleted and the local base brought up to the result. Without one: a merge commit here, then the base is
   * pushed. A base with no remote branch is merged here only, as before.
   */
  async merge(repo: string, path: string): Promise<string> {
    const wt = await this.find(repo, path)
    if (wt.main || !wt.branch) throw new EngineError('nothing to merge')
    // A merge someone else left half done (a conflict being resolved by hand): never ours to finish or undo.
    if ((await this.run('git', ['-C', repo, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0) {
      throw new EngineError(`a merge is already in progress in ${repo}: finish or abort it first, nothing was changed`)
    }
    if ((await this.git(repo, 'status', '--porcelain', '--untracked-files=no')).trim()) {
      throw new EngineError('the main checkout has uncommitted changes')
    }
    if ((await this.git(path, 'status', '--porcelain')).trim()) throw new EngineError('the worktree has uncommitted changes')
    const base = await this.base(repo)
    await this.onBase(repo, base)
    // Deciding against an origin as it was the last time someone fetched could push over work there, or merge
    // locally a branch whose pull request is waiting on GitHub: no fresh fetch, no merge.
    if ((await this.git(repo, 'remote')).split('\n').includes('origin') && !(await this.fetchOrigin(repo, true))) {
      throw new EngineError(`origin could not be fetched (offline, or no access?): nothing was changed`)
    }
    const sync = await this.baseSync(repo, base)
    if (sync?.behind && sync.ahead) {
      throw new EngineError(`${base} and ${sync.upstream} went different ways (${sync.ahead} commit(s) only here, ${sync.behind} only there): bring them together first, nothing was changed`)
    }
    if (sync?.behind) await this.updateBase(repo)
    const prs = sync ? await this.prsOf(repo, true) : []
    // Squashed on GitHub at this very tip (a second click, or a list not refreshed yet): none of its commits are in
    // the base, so git would merge them all over again with a merge commit of its own.
    const tip = (await this.git(repo, 'rev-parse', `refs/heads/${wt.branch}`)).trim()
    const squashed = prs.find((p) => p.branch === wt.branch && p.state === 'MERGED' && p.head === tip)
    if (squashed) throw new EngineError(`${wt.branch} is already in ${base}: pull request #${squashed.number} was merged on GitHub, nothing was changed`)
    const pr = prs.find((p) => p.branch === wt.branch && p.state === 'OPEN')
    if (sync && pr) return this.mergeOnGithub(repo, wt.branch, base, sync.upstream, pr)
    const r = await this.run('git', ['-C', repo, 'merge', '--no-ff', '--no-edit', wt.branch])
    if (r.code === 0) return [r.stdout.trim(), await this.pushBase(repo, base, sync)].filter(Boolean).join('\n')
    // Another git process holds the index (a merge from another window, or ramify ui): git refused before touching
    // anything. Said plainly, and no merge --abort below: that would undo the other one.
    if (/index\.lock/.test(r.stderr)) throw new EngineError(`another merge is running in ${repo}: wait for it, nothing was changed`)
    // -z: names with accents or spaces come through as they are, not quoted and escaped.
    const conflicted = (await this.git(repo, 'diff', '--name-only', '-z', '--diff-filter=U')).split('\0').filter(Boolean)
    const rebuilt = conflicted.length ? await this.rebuildGenerated(repo, conflicted) : null
    if (rebuilt?.ok) return [`merged ${wt.branch}; regenerated: ${conflicted.join(', ')}`, await this.pushBase(repo, base, sync)].filter(Boolean).join('\n')
    // Only a merge this call started and left in conflict is undone; any other refusal changed nothing.
    if (!conflicted.length) throw new EngineError(`merge failed, nothing was changed:\n${(r.stdout + r.stderr).trim() || 'git merge failed'}`)
    await this.run('git', ['-C', repo, 'merge', '--abort'])
    if (rebuilt) throw new EngineError(`generated files could not be rebuilt, nothing was changed:\n${rebuilt.output}`)
    // One `conflict: <path>` line per file, then git's own words: the UI lists the files from these lines.
    throw new EngineError([`merge conflict, nothing was changed:`, ...conflicted.map((f) => `conflict: ${f}`), (r.stdout + r.stderr).trim()].join('\n'))
  }

  /** Send the base to its remote branch after a local merge. The merge stays either way: a failed push is said, not undone. */
  private async pushBase(repo: string, base: string, sync: BaseSync | null): Promise<string> {
    if (!sync) return ''
    const remote = sync.upstream.split('/')[0]
    const push = await this.run('git', ['-C', repo, 'push', '--quiet', remote, `refs/heads/${base}:refs/heads/${sync.upstream.slice(remote.length + 1)}`], undefined, 120_000)
    return push.code === 0 ? `pushed to ${sync.upstream}` : `not pushed to ${sync.upstream}: ${(push.stderr || push.stdout).trim() || 'push failed'}`
  }

  private async mergeOnGithub(repo: string, branch: string, base: string, upstream: string, pr: PullRequest): Promise<string> {
    const remote = upstream.split('/')[0]
    const tip = (await this.git(repo, 'rev-parse', `refs/heads/${branch}`)).trim()
    // GitHub merges what it has: send the branch first. A branch GitHub has moved on is not overwritten (no force).
    if (pr.head !== tip) {
      const push = await this.run('git', ['-C', repo, 'push', '--quiet', remote, `refs/heads/${branch}:refs/heads/${branch}`], undefined, 120_000)
      if (push.code !== 0) throw new EngineError(`${branch} could not be sent to GitHub, nothing was merged:\n${(push.stderr || push.stdout).trim()}`)
    }
    const gh = async (args: string[], what: string) => {
      const r = await this.run('gh', args, repo, 120_000)
      if (r.code !== 0) throw new EngineError(`${what}, nothing was merged:\n${(r.stderr || r.stdout).trim() || 'is gh installed and signed in (gh auth login)?'}`)
    }
    if (pr.draft) await gh(['pr', 'ready', String(pr.number)], `pull request #${pr.number} could not leave draft`)
    // --match-head-commit: GitHub merges exactly the commit checked here. No --delete-branch: gh would also delete
    // the local branch, which its worktree still has checked out ("used by worktree"); that goes with the worktree.
    await gh(['pr', 'merge', String(pr.number), '--squash', '--match-head-commit', tip], `pull request #${pr.number} could not be merged on GitHub`)
    this.prCache.delete(repo)
    const del = await this.run('git', ['-C', repo, 'push', '--quiet', remote, '--delete', branch], undefined, 60_000)
    const said = [`merged on GitHub: #${pr.number} (squash)`, del.code === 0 ? `${branch} deleted on GitHub` : '']
    try { said.push(await this.updateBase(repo)) } catch (e) { said.push(`not updated here: ${(e as Error).message}`) }
    return said.filter(Boolean).join('\n')
  }

  /**
   * A merge whose only conflicts are generated files (marked `ramify-generated` in .gitattributes, such as
   * a build output committed to the repository) is finished by the project's own .worktree/merge.sh, which
   * rebuilds them from the merged sources. Null when that does not apply: a real conflict stays one.
   */
  private async rebuildGenerated(repo: string, files: string[]): Promise<{ ok: boolean; output: string } | null> {
    const script = join(repo, '.worktree', 'merge.sh')
    if (!existsSync(script)) return null
    // Mid-merge, the working tree already holds what the branch brought: only the script and the attributes the
    // base had are trusted, never ones the branch being merged adds or changes.
    if ((await this.run('git', ['-C', repo, 'diff', '--cached', '--quiet', 'HEAD', '--', '.worktree/merge.sh', '.gitattributes'])).code !== 0) return null
    // -z: path, attribute, value, each ended by NUL, with the path as it is (no quoting of accents).
    const attrs = (await this.git(repo, 'check-attr', '-z', 'ramify-generated', '--', ...files)).split('\0')
    const generated = new Set<string>()
    for (let i = 0; i + 2 < attrs.length; i += 3) if (attrs[i + 2] === 'set') generated.add(attrs[i])
    if (!files.every((f) => generated.has(f))) return null
    // Either side will do: the script rebuilds them anyway. (A file deleted on one side has no "theirs": fine.)
    await this.run('git', ['-C', repo, 'checkout', '--theirs', '--', ...files.map((f) => `:(literal)${f}`)])
    const tail = (out: string) => out.trim().split('\n').slice(-12).join('\n')
    const s = await this.run(WIN ? gitBash(this.env) : 'bash', [WIN ? script.replace(/\\/g, '/') : script], repo)
    if (s.code !== 0) return { ok: false, output: tail(s.stdout + s.stderr) }
    await this.run('git', ['-C', repo, 'add', '-A', '--', ':(attr:ramify-generated)'])
    if ((await this.git(repo, 'diff', '--name-only', '--diff-filter=U')).trim()) return { ok: false, output: 'conflicts remain after rebuilding' }
    const c = await this.run('git', ['-C', repo, 'commit', '--no-edit'])
    return c.code === 0 ? { ok: true, output: '' } : { ok: false, output: tail(c.stdout + c.stderr) }
  }

  /** Create a worktree (with setup) without starting the agent. */
  async create(repo: string, req: CreateRequest): Promise<Created> {
    const branch = req.branch.trim()
    if (!/^[\w./-]+$/.test(branch) || branch.startsWith('-')) throw new EngineError('invalid branch name')
    const args = ['new', branch, '--no-launch']
    if (req.agent && !/^[\w.-]+$/.test(req.agent)) throw new EngineError('invalid agent name')
    if (req.agent) args.push('-a', launchBin(req.agent))
    if (req.base) args.push('-f', req.base)
    const out = await this.mustBin(args, repo)
    const path = out.trim().split('\n').pop() ?? ''
    return { path, command: req.agent ? this.launchCommand(path, req.agent, req.prompt) : null }
  }

  // --- control center ----------------------------------------------------------

  /** Health of every branch being built: the worktrees, and the main checkout when someone works in it. */
  async health(repo: string): Promise<Health> {
    await this.fetchOrigin(repo)
    const base = await this.base(repo)
    const wts = await this.worktrees(repo)
    const files = new Map<string, Set<string>>()
    const out: BranchHealth[] = []
    for (const w of wts) {
      // The main checkout counts only while an agent works in it: your own edits there are not a branch being built.
      if (w.main && !w.running.length) continue
      const at = w.path
      let behind = 0
      let ahead = 0
      if (!w.main && w.branch) {
        const counts = (await this.git(repo, 'rev-list', '--left-right', '--count', `${base}...${w.branch}`)).trim().split(/\s+/)
        behind = Number(counts[0]) || 0
        ahead = Number(counts[1]) || 0
      }
      const mb = w.main ? 'HEAD' : ((await this.git(at, 'merge-base', base, 'HEAD')).trim() || 'HEAD')
      // Committed and uncommitted changes against the fork point, the size a reviewer will read.
      let added = 0
      let deleted = 0
      const touched = new Set<string>()
      const numstat = (await this.git(at, 'diff', '--no-ext-diff', '--no-textconv', '-z', '--numstat', mb, '--')).split('\0')
      for (let i = 0; i < numstat.length; i++) {
        const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(numstat[i])
        if (!m) continue
        added += Number(m[1]) || 0
        deleted += Number(m[2]) || 0
        const name = m[3] || numstat[i + 2] // renames: "a\tb\t" then old\0new
        if (!m[3]) i += 2
        if (name) touched.add(name)
      }
      for (const f of (await this.git(at, 'ls-files', '-z', '--others', '--exclude-standard')).split('\0').filter(Boolean)) touched.add(f)
      if (!w.main) files.set(w.branch, touched)
      const upstream = (await this.run('git', ['-C', at, 'rev-parse', '--abbrev-ref', '@{upstream}'])).code === 0
      const unpushed = upstream ? Number((await this.git(at, 'rev-list', '--count', '@{upstream}..HEAD')).trim()) || 0 : null
      const last = Number((await this.git(at, 'log', '-1', '--format=%ct')).trim()) || null
      const tipIsBase = !w.main && (await this.git(repo, 'rev-parse', w.branch)).trim() === (await this.git(repo, 'rev-parse', base)).trim()
      out.push({
        path: w.path, branch: w.branch, main: w.main, agent: w.agent, running: w.running,
        ahead, behind, uncommitted: w.changes, added, deleted, files: touched.size, unpushed, lastCommit: last,
        merged: !w.main && !!w.branch && !w.changes && !tipIsBase && (
          (ahead === 0 && (await this.run('git', ['-C', repo, 'merge-base', '--is-ancestor', w.branch, base])).code === 0)
          // Squashed on GitHub: none of its commits are in the base, but its pull request went in at this very tip.
          || (ahead > 0 && !!(await this.squashedTip(repo, w.branch)))),
        overlaps: [],
        ready: w.ready ?? null,
      })
    }
    // Two branches changing the same file will meet at merge time: say so now.
    for (const b of out) {
      const mine = files.get(b.branch)
      if (!mine || b.main) continue
      b.overlaps = [...files.entries()].filter(([name, theirs]) => name !== b.branch && [...mine].some((f) => theirs.has(f))).map(([name]) => name)
    }
    return { base, branches: out, sync: await this.baseSync(repo, base) }
  }

  /** Pull requests through the gh CLI (the desktop app uses the signed-in account instead when it can). */
  async pullRequests(repo: string): Promise<PullRequest[]> {
    const r = await this.run('gh', ['pr', 'list', '--state', 'all', '--limit', '100', '--json', 'number,url,state,isDraft,title,headRefName,headRefOid'], repo)
    if (r.code !== 0) return []
    try {
      return (JSON.parse(r.stdout) as { number: number; url: string; state: PullRequest['state']; isDraft: boolean; title: string; headRefName: string; headRefOid: string }[])
        .map((p) => ({ number: p.number, url: p.url, state: p.state, draft: p.isDraft, title: p.title, branch: p.headRefName, head: p.headRefOid }))
    } catch { return [] }
  }

  async updateFromBase(repo: string, path: string): Promise<string> {
    const wt = await this.find(repo, path)
    if (wt.main || !wt.branch) throw new EngineError('the main checkout is the base')
    if ((await this.git(path, 'status', '--porcelain', '--untracked-files=no')).trim()) throw new EngineError('commit or stash the changes in the worktree first')
    const base = await this.base(repo)
    const r = await this.run('git', ['-C', path, 'merge', '--no-edit', base])
    if (r.code !== 0) {
      await this.run('git', ['-C', path, 'merge', '--abort'])
      throw new EngineError(`${base} and ${wt.branch} conflict: nothing was changed. Ask the agent to merge ${base} and resolve it.`)
    }
    return `${wt.branch} ← ${base}`
  }

  async openPr(repo: string, path: string): Promise<string> {
    const wt = await this.find(repo, path)
    if (wt.main || !wt.branch) throw new EngineError('open pull requests from a branch, not the main checkout')
    if (!(await this.git(repo, 'config', '--get', 'remote.origin.url')).includes('github.com')) throw new EngineError('this repository has no GitHub remote')
    const push = await this.run('git', ['-C', path, 'push', '-u', 'origin', wt.branch])
    if (push.code !== 0) throw new EngineError((push.stderr || push.stdout).trim() || 'push failed')
    const pr = await this.run('gh', ['pr', 'create', '--draft', '--fill', '--head', wt.branch], path)
    if (pr.code !== 0) throw new EngineError((pr.stderr || pr.stdout).trim() || 'gh pr create failed')
    return pr.stdout.trim().split('\n').pop() ?? wt.branch
  }

  /**
   * A draft pull request for a branch its agent already pushed (nothing is pushed here), unless one exists.
   * Returns its URL, or null when there is nothing to do.
   */
  async draftPrIfPushed(repo: string, path: string, existing: { branch: string }[]): Promise<string | null> {
    const wt = await this.find(repo, path)
    if (wt.main || !wt.branch || existing.some((p) => p.branch === wt.branch)) return null
    if (!(await this.git(repo, 'config', '--get', 'remote.origin.url')).includes('github.com')) return null
    if ((await this.run('git', ['-C', path, 'rev-parse', '--abbrev-ref', '@{upstream}'])).code !== 0) return null
    if (Number((await this.git(path, 'rev-list', '--count', '@{upstream}..HEAD')).trim())) return null
    const base = await this.base(repo)
    if (!Number((await this.git(repo, 'rev-list', '--count', `${base}..${wt.branch}`)).trim())) return null
    const pr = await this.run('gh', ['pr', 'create', '--draft', '--fill', '--head', wt.branch], path)
    return pr.code === 0 ? pr.stdout.trim().split('\n').pop() ?? null : null
  }

  /** Commits per day, every branch, for the contribution grid. */
  async commitDays(repo: string, days: number): Promise<Record<number, number>> {
    const since = Math.floor(Date.now() / 1000) - days * 86400
    const out = await this.git(repo, 'log', '--all', `--since=${since}`, '--format=%ct')
    const counts: Record<number, number> = {}
    for (const line of out.split('\n')) {
      const t = Number(line)
      if (!t) continue
      const d = new Date(t * 1000)
      const day = Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 1000)
      counts[day] = (counts[day] ?? 0) + 1
    }
    return counts
  }

  /**
   * Commits of one local day (`day` = its midnight, unix seconds) on every branch, newest first.
   * It walks the same window as commitDays and filters the day here: `--since` stops at the first older
   * commit, so a narrow window can skip commits whose dates are out of order (rebases, cherry-picks) and
   * the day would show fewer commits than its square in the grid.
   */
  async dayCommits(repo: string, day: number): Promise<TimelineCommit[]> {
    const since = Math.min(day, Math.floor(Date.now() / 1000) - 371 * 86400)
    const out = await this.git(repo, 'log', '--all', '--no-ext-diff', `--since=${since}`, '--format=%H%x1f%ct%x1f%s%x1e', '--')
    const d = new Date(day * 1000)
    const next = Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() / 1000)
    return out.split('\x1e').map((l) => l.trim()).filter(Boolean).map((l) => {
      const [hash, ct, subject] = l.split('\x1f')
      return { hash, time: Number(ct), subject }
    }).filter((c) => c.time >= day && c.time < next).sort((a, b) => b.time - a.time).slice(0, 300)
  }

  // --- timeline ----------------------------------------------------------------

  private async commitsOf(repo: string, ...range: string[]): Promise<TimelineCommit[]> {
    const out = await this.git(repo, 'log', '--no-ext-diff', '-n', '400', '--format=%H%x1f%ct%x1f%s%x1e', ...range, '--')
    return out.split('\x1e').map((l) => l.trim()).filter(Boolean).map((l) => {
      const [hash, ct, subject] = l.split('\x1f')
      return { hash, time: Number(ct), subject }
    }).sort((a, b) => a.time - b.time)
  }

  private async commitTime(repo: string, ref: string): Promise<number> {
    return Number((await this.git(repo, 'log', '-1', '--format=%ct', ref)).trim()) || 0
  }

  /**
   * Every local branch, and every branch merged into the base within the range even if it was deleted
   * (rebuilt from its merge commit): where it forked, its commits, where it was merged.
   */
  async timeline(repo: string, days: number): Promise<Timeline> {
    const now = Math.floor(Date.now() / 1000)
    const base = await this.base(repo)
    const since = days > 0 ? now - days * 86400 : 0
    const sinceArgs = since ? [`--since=${since}`] : []
    const [wts, refs, baseCommits] = await Promise.all([
      this.worktrees(repo).catch(() => [] as Worktree[]),
      this.git(repo, 'for-each-ref', 'refs/heads', '--format=%(refname:short)%1f%(objectname)'),
      this.commitsOf(repo, '--first-parent', ...sinceArgs, base),
    ])
    const branches: TimelineBranch[] = []
    const seenTips = new Set<string>()
    const week = now - 7 * 86400

    for (const line of refs.split('\n').filter(Boolean)) {
      const [name, tip] = line.split('\x1f')
      if (name === base) continue
      seenTips.add(tip)
      const inBase = (await this.run('git', ['-C', repo, 'merge-base', '--is-ancestor', name, base])).code === 0
      // A branch already merged forks where the base stood before its merge commit, not at its own tip.
      let merge: TimelineBranch['merge'] = null
      let forkHash = (await this.git(repo, 'merge-base', base, name)).trim()
      if (inBase) {
        // The merge that brought this branch in: its second parent contains the branch and its first does not.
        // (A later merge of another branch is also on the ancestry path, so the first one found is not enough.)
        const candidates = (await this.git(repo, 'rev-list', '--ancestry-path', '--merges', '--reverse', '-n', '50', `${name}..${base}`)).split('\n').filter(Boolean)
        for (const m of candidates) {
          const inSecond = (await this.run('git', ['-C', repo, 'merge-base', '--is-ancestor', name, `${m}^2`])).code === 0
          const inFirst = (await this.run('git', ['-C', repo, 'merge-base', '--is-ancestor', name, `${m}^1`])).code === 0
          if (inSecond && !inFirst) {
            merge = { hash: m, time: await this.commitTime(repo, m) }
            forkHash = (await this.git(repo, 'merge-base', `${m}^1`, name)).trim()
            break
          }
        }
      }
      if (!forkHash) continue
      const commits = await this.commitsOf(repo, `${forkHash}..${name}`)
      // In the base without a merge commit: fast-forwarded if the base moved past it, fresh if it is the base's tip.
      const baseTip = (await this.git(repo, 'rev-parse', base)).trim()
      const merged = inBase && (merge ? commits.length > 0 : tip !== baseTip)
      const wt = wts.find((w) => w.branch === name)
      const last = commits.at(-1)?.time ?? 0
      branches.push({
        name, agent: wt?.agent || null, exists: true, live: !!wt?.running.length, worktree: wt?.path ?? null,
        status: merged ? 'merged' : last >= week || wt?.running.length || !commits.length ? 'active' : 'stale',
        fork: { hash: forkHash, time: await this.commitTime(repo, forkHash) }, merge, commits,
      })
    }

    // Branches merged and deleted: each merge commit on the base names one in its subject.
    // Capped: a long history with thousands of merged pull requests must not cost thousands of git calls.
    const merges = await this.git(repo, 'log', '--first-parent', '--merges', '-n', '200', ...sinceArgs, '--format=%H%x1f%P%x1f%ct%x1f%s%x1e', base, '--')
    const known = new Set(branches.flatMap((b) => b.commits.map((c) => c.hash)))
    for (const rec of merges.split('\x1e').map((l) => l.trim()).filter(Boolean)) {
      const [hash, parents, ct, subject] = rec.split('\x1f')
      const [p1, p2] = parents.split(' ')
      if (!p2 || seenTips.has(p2) || known.has(p2)) continue
      const name = mergedBranchName(subject) ?? p2.slice(0, 7)
      const forkHash = (await this.git(repo, 'merge-base', p1, p2)).trim()
      branches.push({
        name, agent: null, exists: false, live: false, worktree: null, status: 'merged',
        fork: { hash: forkHash, time: await this.commitTime(repo, forkHash) },
        merge: { hash, time: Number(ct) }, commits: await this.commitsOf(repo, `${forkHash}..${p2}`),
      })
    }

    const end = (b: TimelineBranch) => Math.max(b.merge?.time ?? 0, b.commits.at(-1)?.time ?? b.fork.time)
    const inRange = branches.filter((b) => !since || b.status !== 'merged' || end(b) >= since)
    // Newest activity first, live ones on top.
    inRange.sort((a, b) => Number(b.live) - Number(a.live) || end(b) - end(a))
    const from = since || Math.min(now, ...baseCommits.map((c) => c.time), ...inRange.map((b) => b.fork.time))
    return { base, from, now, baseCommits, branches: inRange }
  }

  /** Shell command that starts `agent` inside the worktree at `path`. */
  launchCommand(path: string, agent: string, prompt?: string): string {
    if (!/^[\w.-]+$/.test(agent)) throw new EngineError('invalid agent name')
    const parts = [WIN ? this.bin.replace(/\\/g, '/') : this.bin, 'open', path, '-a', launchBin(agent)]
    if (prompt) parts.push('-p', prompt)
    return `cd ${shellQuote(path)} && ${parts.map(shellQuote).join(' ')}`
  }
}

/** Branch name from a merge commit subject (git, GitHub and GitLab wording), or null. */
export function mergedBranchName(subject: string): string | null {
  const m = /^Merge (?:remote-tracking )?branch '(?:origin\/)?([^']+)'/.exec(subject)
    ?? /^Merge pull request #\d+ from [^/\s]+\/(\S+)/.exec(subject)
    ?? /^Merge branch '([^']+)' into/.exec(subject)
  return m ? m[1] : null
}

export function shellQuote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`
}

function safeReaddir(dir: string): string[] {
  try { return readdirSync(dir).filter((n) => !n.startsWith('.')) } catch { return [] }
}
