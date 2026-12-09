import { AlertTriangle, GitCompareArrows, RefreshCw } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import { bridge } from '../bridge'
import { reviewCollisions } from '../agent-review'
import { useStore } from '../store'
import type { Detail, ReviewChecks, Worktree } from '../types'

type Snapshot = { left: Detail; right: Detail }

export function AgentReview({ worktree, peers, repo }: { worktree: Worktree; peers: Worktree[]; repo: string }) {
  const t = useStore((s) => s.t)
  const native = useStore((s) => s.caps?.host !== 'browser')
  const [peer, setPeer] = useState(peers[0]?.path ?? '')
  const [result, setResult] = useState<Snapshot | null>(null)
  const [checks, setChecks] = useState<[ReviewChecks, ReviewChecks] | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadingChecks, setLoadingChecks] = useState(false)
  const [failed, setFailed] = useState(false)
  const generation = useRef(0)
  const id = useId()
  const choice = peers.find((item) => item.path === peer)
  const snapshot = choice && result && result.right.path === choice.path ? result : null
  const collisions = snapshot ? reviewCollisions(snapshot.left, snapshot.right) : []

  async function compare() {
    if (!choice) return
    const ticket = ++generation.current
    setLoading(true)
    setLoadingChecks(false)
    setResult(null)
    setChecks(null)
    setFailed(false)
    try {
      const [left, right] = await Promise.all([bridge.worktree(repo, worktree.path), bridge.worktree(repo, choice.path)])
      if (!left.head || !right.head || left.branch !== worktree.branch || right.branch !== choice.branch) throw new Error('Worktree moved')
      if (generation.current === ticket) setResult({ left, right })
    } catch {
      if (generation.current === ticket) setFailed(true)
    } finally {
      if (generation.current === ticket) setLoading(false)
    }
  }

  async function loadChecks() {
    if (!snapshot) return
    const ticket = generation.current
    setLoadingChecks(true)
    const read = (d: Detail) => d.head
      ? bridge.reviewChecks(repo, d.path, d.head).catch((): ReviewChecks => ({ status: 'unavailable' }))
      : Promise.resolve<ReviewChecks>({ status: 'unavailable' })
    const [left, right] = await Promise.all([read(snapshot.left), read(snapshot.right)])
    if (generation.current === ticket) {
      setChecks([left, right])
      setLoadingChecks(false)
    }
  }

  return <section className="agent-review" aria-label={t('agentReview')}>
    <p className="muted small">{t('reviewDescription')}</p>
    <div className="agent-review-controls">
      <label htmlFor={id}>{t('reviewCompareWith')}</label>
      <select id={id} value={choice?.path ?? ''} disabled={!peers.length} onChange={(e) => {
        ++generation.current
        setPeer(e.target.value)
        setResult(null)
        setChecks(null)
        setFailed(false)
        setLoading(false)
        setLoadingChecks(false)
      }}>
        {!peers.length && <option value="">{t('reviewNoPeers')}</option>}
        {!choice && peers.length > 0 && <option value="">{t('reviewPick')}</option>}
        {peers.map((item) => <option key={item.path} value={item.path}>{item.branch}{item.agent ? ' · ' + item.agent : ''}</option>)}
      </select>
      <button className="btn btn-ghost" type="button" disabled={!choice || loading} onClick={() => void compare()}>
        {snapshot ? <RefreshCw size={14} /> : <GitCompareArrows size={14} />}{t(snapshot ? 'reviewRefresh' : 'reviewCompare')}
      </button>
    </div>
    {loading && <p role="status">{t('reviewLoading')}</p>}
    {failed && <p role="alert">{t('reviewFailed')}</p>}
    {snapshot && <>
      <div className="agent-review-summary">
        <p role="status" className={(collisions.length ? 'warn' : 'muted')}>
          {collisions.length > 0 && <AlertTriangle size={15} aria-hidden="true" />} {t('reviewSharedCount', { count: collisions.length })}
        </p>
        <p className="muted small">{t('reviewSnapshot')}</p>
      </div>
      {collisions.length > 0 ? <ul className="agent-review-paths">
        {collisions.map((row) => <li key={row.path}>
          <code>{row.path}</code>
          <div className="agent-review-sides">
            {[row.left, row.right].map((side, index) => <div key={index}>
              <span className="muted small">{index === 0 ? snapshot.left.branch : snapshot.right.branch}</span>
              {side.map((f) => <div key={f.file} className="agent-review-path-info">
                <span className="chip">{t(f.status === 'R' ? 'reviewRenamed' : f.status === 'D' ? 'reviewDeleted' : 'reviewChanged')}</span>
                {f.previousFile && <code>{f.previousFile} → {f.file}</code>}
                {f.uncommitted && <span className="muted small">{t('pending')}</span>}
              </div>)}
            </div>)}
          </div>
        </li>)}
      </ul> : <p className="muted small">{t('reviewNoShared')}</p>}
      <div className="agent-review-branches">
        {[snapshot.left, snapshot.right].map((d, index) => {
          const checked = checks?.[index]
          const uncommitted = d.hasLocalChanges ?? d.files.some((f) => f.uncommitted)
          return <div key={d.path} className="agent-review-branch">
            <strong>{d.branch}</strong>
            <span className="muted small">{t('reviewFileCount', { count: d.files.length })}{d.head ? ' · ' + d.head.slice(0, 7) : ''}</span>
            {uncommitted && <span className="warn small">{t('reviewDirty')}</span>}
            {checked?.status === 'ok' ? checked.runs.length > 0 ? <ul className="agent-review-checks">
              {checked.runs.map((r) => <li key={r.id}><span>{r.name}</span><span className={'agent-review-ci-' + r.outcome}>{t(r.outcome)}</span></li>)}
            </ul> : <span className="muted small">{t('reviewNoRuns')}</span>
              : <span className="muted small">{t(checked?.status === 'stale' ? 'reviewStale' : checked || !native ? 'reviewCiUnavailable' : 'reviewCiNotRead')}</span>}
          </div>
        })}
      </div>
      {native && <p><button className="btn btn-ghost" type="button" disabled={loadingChecks} onClick={() => void loadChecks()}>{t(loadingChecks ? 'reviewCiLoading' : 'reviewCiAction')}</button></p>}
    </>}
  </section>
}
