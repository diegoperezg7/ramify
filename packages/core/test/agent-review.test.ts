import './isolate.ts'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Engine } from '../src/engine.ts'

test('review reports named Actions runs only for the exact local HEAD, or an honest unavailable state', { skip: process.platform === 'win32' }, async () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'ramify-review-checks-')))
  const repo = join(d, 'repo')
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' }
  const git = (at: string, ...args: string[]) => execFileSync('git', ['-C', at, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim()
  try {
    git(d, 'init', '-b', 'main', repo)
    git(repo, 'commit', '--allow-empty', '-m', 'fixture')
    const head = git(repo, 'rev-parse', 'HEAD')
    const wrong = 'b'.repeat(40)
    git(repo, 'remote', 'add', 'origin', 'https://github.com/test-org/test-repo.git')
    writeFileSync(join(d, 'gh'), `#!/bin/sh
[ "$1" = api ] && [ "$2" = --hostname ] && [ "$3" = github.com ] && [ "$4" = 'repos/test-org/test-repo/actions/runs?head_sha=${head}&per_page=30' ] || exit 1
cat <<'JSON'
${JSON.stringify({ workflow_runs: [
      { id: 1, head_sha: head, status: 'completed', conclusion: 'success', name: 'Unit tests' },
      { id: 2, head_sha: head, status: 'queued', name: 'Integration' },
      { id: 3, head_sha: head, status: 'completed', conclusion: 'failure', name: 'Build' },
      { id: 4, head_sha: wrong, status: 'completed', conclusion: 'success', name: 'Old branch' },
    ] })}
JSON
`, { mode: 0o755 })
    const engine = new Engine({ bin: '/unused', env: { ...env, PATH: d + ':' + env.PATH } })
    assert.deepEqual(await engine.reviewChecks(repo, repo, head), { status: 'ok', runs: [
      { id: 1, name: 'Unit tests', outcome: 'reviewPassed' },
      { id: 2, name: 'Integration', outcome: 'reviewPendingRun' },
      { id: 3, name: 'Build', outcome: 'reviewFailedRun' },
    ] })
    assert.deepEqual(await engine.reviewChecks(repo, repo, wrong), { status: 'stale' })
    assert.deepEqual(await engine.reviewChecks(repo, repo, '--option'), { status: 'unavailable' })
    git(repo, 'remote', 'set-url', 'origin', 'https://not-github.com/test-org/test-repo')
    assert.deepEqual(await engine.reviewChecks(repo, repo, head), { status: 'unavailable' })
  } finally { rmSync(d, { recursive: true, force: true }) }
})
