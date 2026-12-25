import { AlertTriangle, ArrowUpRight, CircleCheck, FolderGit2, GitBranch, GitCommit, Workflow } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { bridge } from '../bridge'
import { liveMapNodes, matchesMapFilter, type MapFilter, type MapNode, type MapStatus } from '../live-map'
import { useStore } from '../store'
import type { ReviewChecks, State } from '../types'
import { AgentBadge } from './AgentBadge'

const STATUS_KEY = {
  conflict: 'mapConflict', overlap: 'mapOverlap', waiting: 'mapWaiting', queued: 'mapQueued',
  working: 'mapWorking', ready: 'mapReady', open: 'mapOpen', quiet: 'mapQuiet',
} as const
const FILTER_KEY = { all: 'mapAll', active: 'mapActive', attention: 'mapAttention' } as const
const PREVIEW_LIMIT = 6

type Read<T> = { status: 'loading' | 'error'; data: null } | { status: 'ok'; data: T }

function useLocalRead<T>(read: () => Promise<T>, interval: number, enabled = true): Read<T> {
  const [result, setResult] = useState<Read<T>>({ status: 'loading', data: null })
  useEffect(() => {
    if (!enabled) return
    let disposed = false
    let busy = false
    async function tick() {
      if (disposed || busy) return
      busy = true
      try {
        const data = await read()
        if (!disposed) setResult({ status: 'ok', data })
      } catch {
        if (!disposed) setResult({ status: 'error', data: null })
      } finally { busy = false }
    }
    void tick()
    const id = setInterval(() => { if (!document.hidden) void tick() }, interval)
    return () => { disposed = true; clearInterval(id) }
  }, [read, interval, enabled])
  return result
}

export function LiveMap({ state, repo, compact }: { state: State; repo: string; compact: boolean }) {
  const t = useStore((s) => s.t)
  const lang = useStore((s) => s.lang)
  const caps = useStore((s) => s.caps)
  const connected = useStore((s) => s.conn === 'ok')
  const native = !!caps && caps.host !== 'browser'
  const [filter, setFilter] = useState<MapFilter>('all')
  const [picked, setPicked] = useState<string | null>(null)
  const panelId = useId()
  const readHealth = useCallback(() => bridge.health(repo, true), [repo])
  const readSessions = useCallback(() => bridge.sessions(), [])
  const health = useLocalRead(readHealth, 15_000, native)
  const sessions = useLocalRead(readSessions, 5_000, !!caps?.sessions)
  const { base, branches } = useMemo(() => liveMapNodes(state, sessions.data, health.data, caps?.platform === 'win32'), [state, sessions.data, health.data, caps?.platform])
  const visible = branches.filter((n) => matchesMapFilter(n, filter))
  const selected = picked === base?.worktree.path ? base : visible.find((n) => n.worktree.path === picked)
  const nodes = base ? [base, ...branches] : branches
  const counters = {
    all: branches.length,
    active: nodes.filter((n) => matchesMapFilter(n, 'active')).length,
    attention: nodes.filter((n) => matchesMapFilter(n, 'attention')).length,
  }
  const filters = {
    all: branches.length, active: branches.filter((n) => matchesMapFilter(n, 'active')).length,
    attention: branches.filter((n) => matchesMapFilter(n, 'attention')).length,
  }
  const select = (path: string) => setPicked((current) => current === path ? null : path)
  const pack = (list: MapNode[]) => list.map((n) => n.worktree.path).join('\u0000')
  // When the filter hides a selected worktree, clear the selection instead of opening it again on a later refresh.
  const visiblePaths = pack(visible)
  const basePath = base?.worktree.path
  useEffect(() => {
    if (picked && picked !== basePath && !visiblePaths.split('\u0000').includes(picked)) setPicked(null)
  }, [picked, basePath, visiblePaths])
  const inspect = selected && <MapInspector key={selected.worktree.path + '\u0000' + selected.worktree.branch} node={selected}
    repo={repo} base={state.base} native={native} canReadSessions={!!caps?.sessions} id={panelId} />

  return (
    <main className="live-map">
      <header className="live-map-header">
        <div>
          <div className="live-map-kicker"><Workflow size={15} aria-hidden="true" />{t('mapKicker')}</div>
          <h1>{t('viewLiveMap')}</h1>
          <p>{t('mapHint')}</p>
        </div>
        <dl className="live-map-totals" aria-label={t('mapSummary')}>
          {(['all', 'active', 'attention'] as const).map((key) => <div key={key}><dt>{t(key === 'all' ? 'mapWorktrees' : FILTER_KEY[key])}</dt><dd>{counters[key].toLocaleString(lang)}</dd></div>)}
        </dl>
      </header>
      <div className="live-map-toolbar">
        <div className="live-map-filters" role="group" aria-label={t('mapFilter')}>
          {(['all', 'active', 'attention'] as const).map((key) => <button key={key} type="button" aria-pressed={filter === key}
            onClick={() => setFilter(key)}>{t(FILTER_KEY[key])} <span>{filters[key]}</span></button>)}
        </div>
        <span className="live-map-source"><i className={connected ? 'is-on' : ''} aria-hidden="true" />{t(connected ? 'mapLocalLive' : 'mapLastRead')}</span>
      </div>
      {(health.status === 'error' || sessions.status === 'error') && <p className="live-map-notice muted small" role="status">{t('mapPartial')}</p>}
      <div className={`live-map-layout${compact ? ' is-compact' : ''}`}>
        <section className="live-map-board" aria-label={t('mapWorktrees')}>
          <div className="live-map-hub">
            {base ? <MapButton node={base} title={state.repo} subtitle={state.base} isBase picked={selected === base}
              onPick={() => select(base.worktree.path)} controls={selected === base ? panelId : undefined} /> :
              <div className="live-map-card is-base"><FolderGit2 size={22} aria-hidden="true" /><div className="live-map-label"><strong>{state.repo}</strong><code>{state.base}</code></div></div>}
          </div>
          {compact && selected === base && inspect}
          {visible.length > 0 ? <ul className="live-map-branches">
            {visible.map((node) => <li key={node.worktree.path} className={`live-map-arm${selected === node ? ' is-selected' : ''}`}>
              <MapButton node={node} title={node.worktree.branch || t('mapDetached')} picked={selected === node}
                onPick={() => select(node.worktree.path)} controls={selected === node ? panelId : undefined} />
              {compact && selected === node && inspect}
            </li>)}
          </ul> : <p className="live-map-empty">{t(branches.length ? 'mapFilterEmpty' : 'mapEmpty')}</p>}
        </section>
        {!compact && (inspect || <aside className="live-map-inspector live-map-placeholder">
          <div className="live-map-placeholder-icon"><GitBranch size={21} aria-hidden="true" /></div>
          <h2>{t('mapInspect')}</h2>
          <p className="muted small">{t('mapInspectHint')}</p>
        </aside>)}
      </div>
    </main>
  )
}

function Status({ status }: { status: MapStatus }) {
  const t = useStore((s) => s.t)
  return <span className="live-map-status" data-status={status}><i aria-hidden="true" />{t(STATUS_KEY[status])}</span>
}

function MapButton({ node, title, subtitle, picked, onPick, isBase, controls }: {
  node: MapNode; title: string; subtitle?: string; picked: boolean; onPick: () => void; isBase?: boolean; controls?: string
}) {
  const t = useStore((s) => s.t)
  const { worktree, agents, statuses } = node
  return <button type="button" className={`live-map-card${isBase ? ' is-base' : ''}`} aria-expanded={picked}
    aria-controls={controls} data-status={statuses[0]} onClick={onPick}>
    <span className="live-map-card-top">
      <span className="live-map-icon" aria-hidden="true">
        {isBase ? <FolderGit2 size={21} /> : agents[0] ? <AgentBadge agent={agents[0]} size={27} /> : <GitBranch size={17} />}
      </span>
      <span className="live-map-label"><strong>{title}</strong>
        {isBase ? <code>{subtitle}</code> : <span>{agents.length ? agents.join(' · ') : t('noAgent')}</span>}
      </span>
      <ArrowUpRight size={14} className="live-map-arrow" aria-hidden="true" />
    </span>
    <span className="live-map-card-bottom">
      <Status status={statuses[0]} />
      {statuses.length > 1 && <span className="muted small" title={statuses.slice(1).map((s) => t(STATUS_KEY[s])).join(', ')}>+{statuses.length - 1}</span>}
      {!isBase && <span className="live-map-changes muted" title={t('mapCounts', { commits: worktree.commits, changes: worktree.changes })}>
        <GitCommit size={13} aria-hidden="true" />{worktree.commits}
        {worktree.changes > 0 && <span className="warn">+{worktree.changes}</span>}
      </span>}
    </span>
  </button>
}

function MapInspector({ node, repo, base, native, canReadSessions, id }: {
  node: MapNode; repo: string; base: string; native: boolean; canReadSessions: boolean; id: string
}) {
  const t = useStore((s) => s.t)
  const select = useStore((s) => s.select)
  const setView = useStore((s) => s.setView)
  const { worktree, sessions, statuses, overlaps } = node
  const { path, branch } = worktree
  const readDetail = useCallback(async () => {
    const d = await bridge.worktree(repo, path)
    if (d.path !== path || d.branch !== branch) throw new Error('Worktree moved')
    return d
  }, [repo, path, branch])
  const detail = useLocalRead(readDetail, 5_000)
  const snapshot = detail.data
  const head = snapshot?.head
  const [checks, setChecks] = useState<{ head: string; data: ReviewChecks } | null>(null)
  const [checking, setChecking] = useState(false)
  const checkingRef = useRef(false)
  const currentChecks = head && checks?.head === head ? checks.data : null
  const lastChecksMoved = !!head && !!checks && checks.head !== head
  const titleId = useId()

  async function check() {
    if (!head || checkingRef.current) return
    checkingRef.current = true
    setChecking(true)
    try {
      const data = await bridge.reviewChecks(repo, path, head).catch((): ReviewChecks => ({ status: 'unavailable' }))
      setChecks({ head, data })
    } finally { checkingRef.current = false; setChecking(false) }
  }

  return <aside id={id} className="live-map-inspector" aria-labelledby={titleId}>
    <header>
      <div className="live-map-kicker"><GitBranch size={14} aria-hidden="true" />{t(branch === base ? 'mapBase' : 'worktreeOne')}</div>
      <h2 id={titleId}>{branch || t('mapDetached')}</h2>
      <div className="live-map-statuses">{statuses.map((status) => <Status key={status} status={status} />)}</div>
    </header>
    {overlaps.length > 0 && <p className="live-map-overlap"><AlertTriangle size={15} aria-hidden="true" />
      <span>{t('mapOverlapWith', { branches: overlaps.join(', ') })}</span></p>}
    {sessions.length > 0 ? <section>
      <h3>{t('mapSessions')}</h3>
      <ul className="live-map-session-list">{sessions.map((s) => <li key={s.id}>
        <AgentBadge agent={s.agent} size={20} /><div><strong>{s.agent} · {s.host}</strong>
          <p>{s.task || t('mapNoTask')}</p></div>
      </li>)}</ul>
    </section> : canReadSessions && node.agents.length > 0 && <p className="muted small">{t('mapNoTask')}</p>}
    {detail.status === 'loading' && <p className="muted small" role="status">{t('reviewLoading')}</p>}
    {detail.status === 'error' && <p className="muted small" role="status">{t('mapReadFailed')}</p>}
    {snapshot && <>
      <section>
        <h3>{t('files')} <span>{snapshot.files.length}</span></h3>
        {snapshot.files.length ? <ul className="live-map-file-list">{snapshot.files.slice(0, PREVIEW_LIMIT).map((f) =>
          <li key={f.file}><code>{f.file}</code>{f.uncommitted && <small className="warn">{t('pending')}</small>}</li>)}</ul> : <p className="muted small">{t('noFiles')}</p>}
        {snapshot.files.length > PREVIEW_LIMIT && <p className="muted small">{t('mapMore', { n: snapshot.files.length - PREVIEW_LIMIT })}</p>}
      </section>
      {!worktree.main && <section>
        <h3>{t('commits')} <span>{snapshot.commits.length}</span></h3>
        {snapshot.commits.length ? <ul className="live-map-commit-list">{snapshot.commits.slice(0, PREVIEW_LIMIT).map((c) =>
          <li key={c.hash}><code>{c.hash.slice(0, 7)}</code><span>{c.subject}</span></li>)}</ul> : <p className="muted small">{t('noCommits')} {base}.</p>}
        {snapshot.commits.length > PREVIEW_LIMIT && <p className="muted small">{t('mapMore', { n: snapshot.commits.length - PREVIEW_LIMIT })}</p>}
      </section>}
      {native && head && <section>
        <h3><CircleCheck size={14} aria-hidden="true" />{t('mapChecks')}</h3>
        {currentChecks?.status === 'ok' ? currentChecks.runs.length > 0 ? <>
          <p className="muted small">{t('mapCheckedCommit', { sha: head.slice(0, 7) })}</p>
          <ul className="agent-review-checks">{currentChecks.runs.map((r) => <li key={r.id}>
            <span>{r.name}</span><span className={'agent-review-ci-' + r.outcome}>{t(r.outcome)}</span>
          </li>)}</ul>
        </> : <p className="muted small">{t('reviewNoRuns')}</p> :
          <p className="muted small">{t(lastChecksMoved || currentChecks?.status === 'stale' ? 'mapCheckMoved' : currentChecks ? 'reviewCiUnavailable' : 'reviewCiNotRead')}</p>}
        {(snapshot.hasLocalChanges ?? snapshot.files.some((f) => f.uncommitted)) && <p className="warn small">{t('reviewDirty')}</p>}
        <button type="button" className="btn btn-ghost" onClick={() => void check()} disabled={checking}>{t(checking ? 'reviewCiLoading' : 'reviewCiAction')}</button>
      </section>}
    </>}
    <button type="button" className="btn btn-ghost live-map-open" onClick={() => { setView('repo'); select(path) }}>
      <ArrowUpRight size={14} aria-hidden="true" />{t('mapOpenWorktree')}
    </button>
  </aside>
}
