import type { Detail, FileChange } from './types.ts'

export type Collision = { path: string; left: FileChange[]; right: FileChange[] }

/** Review paths, not merge conflicts: an actual rename also touches the old path. */
export function reviewCollisions(left: Detail, right: Detail): Collision[] {
  const index = (snapshot: Detail) => {
    const byPath = new Map<string, FileChange[]>()
    for (const change of snapshot.files) {
      const paths = new Set([change.file])
      if (change.status === 'R' && change.previousFile) paths.add(change.previousFile)
      for (const path of paths) {
        const entries = byPath.get(path) ?? []
        entries.push(change)
        byPath.set(path, entries)
      }
    }
    return byPath
  }
  const a = index(left)
  const b = index(right)
  return [...a.keys()].filter((path) => b.has(path)).sort((x, y) => x.localeCompare(y))
    .map((path) => ({ path, left: a.get(path)!, right: b.get(path)! }))
}
