import { it } from 'node:test'
import assert from 'node:assert/strict'
import { liveMapNodes, matchesMapFilter } from '../../../ui/web/src/live-map.ts'
import type { AgentSession, BranchHealth, State, Worktree } from '../src/types.ts'

const worktree = (branch: string, patch: Partial<Worktree> = {}): Worktree => ({
  branch, name: branch, path: `/shop/${branch}`, main: false, agent: '', running: [], changes: 0, commits: 0, upstream: '', port: null, ...patch,
})
const initial = (worktrees: Worktree[]): State => ({ repo: 'shop', main: '/shop', base: 'main', worktrees, commits: [], now: 0 })
const session = (patch: Partial<AgentSession> = {}): AgentSession => ({
  id: 'waiting', agent: 'claude', host: 'Terminal', via: 'terminal', inferred: false, cwd: '/shop/feat/a', repo: '/shop',
  branch: 'feat/a', github: null, state: 'waiting', task: 'Improve checkout', start: 0, end: null, lastSeen: 0, ...patch,
})
const health = (patch: Partial<BranchHealth> = {}): BranchHealth => ({
  path: '/shop/feat/a', branch: 'feat/a', main: false, agent: '', running: [], ahead: 1, behind: 0, uncommitted: 1,
  added: 5, deleted: 0, files: 1, unpushed: null, lastCommit: null, merged: false, overlaps: [], ...patch,
})

it('anchors the real base checkout, not a main checkout on a different branch', () => {
  const checkout = worktree('experiment', { main: true, path: '/shop' })
  const base = worktree('main')
  const map = liveMapNodes(initial([checkout, base]), null, null, false)
  assert.equal(map.base?.worktree, base)
  assert.equal(map.branches[0].worktree, checkout)
  assert.equal(liveMapNodes(initial([checkout]), null, null, false).base, null)
})

it('keeps waiting separate from working and attaches only current sessions in the project', () => {
  const a = worktree('feat/a', { agent: 'claude', running: ['claude'] })
  const other = worktree('feat/b', { running: ['codex'] })
  const sessions = [
    session(), session({ id: 'foreign', repo: '/different' }), session({ id: 'closed', end: 42 }),
    session({ id: 'inferred', inferred: true }), session({ id: 'app', via: 'app' }),
  ]
  const { branches: [one, two] } = liveMapNodes(initial([a, other]), sessions, null, false)
  assert.deepEqual(one.sessions.map((s) => s.id), ['waiting'])
  assert.deepEqual(one.agents, ['claude'])
  assert.deepEqual(one.statuses, ['waiting'])
  assert.deepEqual(two.statuses, ['working'])
  assert.equal(matchesMapFilter(one, 'attention'), true)
  assert.equal(matchesMapFilter(two, 'attention'), false)
  assert.equal(matchesMapFilter(two, 'active'), true)
})

it('distinguishes confirmed conflicts, overlaps and explicit ready marks without guessing', () => {
  const a = worktree('feat/a', { changes: 1 })
  const b = worktree('feat/b', { ready: 'waiting' })
  const c = worktree('feat/c', { ready: 'ready' })
  const d = worktree('feat/d', { ready: 'stale' })
  const main = worktree('main', { path: '/shop', main: true })
  const data = initial([main, a, b, c, d])
  const h = health({ conflicted: true, overlaps: ['feat/b', 'feat/deleted'] })
  const states = (s: State, rows: BranchHealth[]) => liveMapNodes(s, null, { base: 'main', branches: rows }, false).branches
  const actual = states(data, [h])
  assert.deepEqual(actual[0].statuses, ['conflict', 'overlap'])
  assert.deepEqual(actual[0].overlaps, ['feat/b'])
  assert.deepEqual(actual[1].statuses, ['queued'])
  assert.deepEqual(actual[2].statuses, ['ready'])
  assert.deepEqual(actual[3].statuses, ['quiet'])
  assert.deepEqual(states(data, [{ ...h, branch: 'feat/old' }])[0].statuses, ['quiet'])
  assert.deepEqual(states(initial([{ ...a, changes: 0 }]), [{ ...h, overlaps: [] }])[0].statuses, ['quiet'])
})

it('compares Windows repo casing and separators without merging similarly named repositories', () => {
  const data = { ...initial([worktree('feat/a')]), main: 'C:/Projects/Shop' }
  const r = liveMapNodes(data, [session({ repo: 'c:\\projects\\shop' }), session({ id: 'no', repo: 'C:/Projects/Shop2' })], null, true)
  assert.deepEqual(r.branches[0].sessions.map((s) => s.id), ['waiting'])
})
