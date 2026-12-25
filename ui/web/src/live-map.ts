import type { AgentSession, BranchHealth, Health, State, Worktree } from './types.ts'

export type MapStatus = 'conflict' | 'overlap' | 'waiting' | 'queued' | 'working' | 'ready' | 'open' | 'quiet'
export type MapFilter = 'all' | 'active' | 'attention'

export interface MapNode {
  worktree: Worktree
  agents: string[]
  sessions: AgentSession[]
  statuses: MapStatus[]
  overlaps: string[]
}

const attention: MapStatus[] = ['conflict', 'overlap', 'waiting', 'queued', 'ready']
const active: MapStatus[] = ['working', 'waiting', 'open']

export function matchesMapFilter(node: MapNode, filter: MapFilter): boolean {
  return filter === 'all' || node.statuses.some((status) => (filter === 'attention' ? attention : active).includes(status))
}

/** Join only real, open sessions to worktrees in this repository. Local status is not a merge prediction. */
export function liveMapNodes(state: State, sessions: AgentSession[] | null, health: Health | null, windows: boolean) {
  const pathKey = (p: string) => windows ? p.replaceAll('\\', '/').toLowerCase() : p
  const byBranch = new Map<string, AgentSession[]>()
  for (const s of sessions ?? []) {
    if (s.end !== null || s.inferred || s.via === 'app' || !s.repo || !s.branch || pathKey(s.repo) !== pathKey(state.main)) continue
    const list = byBranch.get(s.branch) ?? []
    list.push(s)
    byBranch.set(s.branch, list)
  }
  const healthByPath = new Map<string, BranchHealth>((health?.base === state.base ? health.branches : []).map((b) => [b.path, b]))
  const currentBranches = new Set(state.worktrees.map((w) => w.branch))
  const nodes = state.worktrees.map((worktree): MapNode => {
    const seen = byBranch.get(worktree.branch) ?? []
    const candidate = healthByPath.get(worktree.path)
    // The two polls are independent. Never show an old health record for a worktree now on a different branch.
    const b = candidate?.branch === worktree.branch ? candidate : undefined
    const overlaps = b?.overlaps.filter((branch) => currentBranches.has(branch)) ?? []
    const waiting = seen.some((s) => s.state === 'waiting')
    const working = seen.some((s) => s.state === 'working') || worktree.running.some((agent) => {
      const known = seen.filter((s) => s.agent === agent && s.state)
      return !known.length || known.some((s) => s.state === 'working')
    })
    const statuses: MapStatus[] = []
    if (b?.conflicted && worktree.changes > 0) statuses.push('conflict')
    if (overlaps.length) statuses.push('overlap')
    if (waiting) statuses.push('waiting')
    if (worktree.ready === 'waiting') statuses.push('queued')
    if (working) statuses.push('working')
    if (worktree.ready === 'ready' && !worktree.changes && !working && !waiting && !overlaps.length && !b?.merged) statuses.push('ready')
    if (!statuses.length) statuses.push(seen.length ? 'open' : 'quiet')
    return {
      worktree, sessions: seen, overlaps, statuses,
      agents: [...new Set([...seen.map((s) => s.agent), ...worktree.running, worktree.agent].filter(Boolean))],
    }
  })
  const base = nodes.find((n) => n.worktree.branch === state.base) ?? null
  return { base, branches: nodes.filter((n) => n !== base).sort((a, b) => a.worktree.branch.localeCompare(b.worktree.branch) || a.worktree.path.localeCompare(b.worktree.path)) }
}
