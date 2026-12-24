/**
 * Protected branches (docs/adr/0031): branches that only the deployment's admin
 * credential, or a scoped token that says so, may create, move or delete. The
 * deployment names them in `WALGIT_PROTECTED_BRANCHES`.
 *
 * The value is a list of `<repository>:<branch>`, exact names, separated by
 * commas or whitespace (so a branch with a comma in its name cannot be listed).
 * Unset or blank is off.
 *
 * A value that cannot be read protects MORE than it meant, never less. Whoever
 * set it wanted something protected, and a typo that silently protected nothing
 * would be found by the push it was meant to stop:
 *
 *   - an entry whose repository can be read and whose branch cannot: every
 *     branch of that repository;
 *   - an entry whose repository cannot be read, or that may name more than one,
 *     or a value with no entry at all: every branch of every repository.
 */

import { git } from './git'
import { normalizeRepoId } from './repo'

const HEADS = 'refs/heads/'

export interface ProtectedBranches {
  /**
   * What is protected, as the value was read: `repo:branch`, `repo:*` or `*:*`.
   * For the boot line, where a name spelled wrong is seen.
   */
  summary: string
  /** One line per part of the value that could not be read. Empty when it is well formed. */
  errors: readonly string[]
  /** Why `ref` of `repoId` is protected (named, or caught by a malformed value), or `null`. */
  reasonFor(repoId: string, ref: string): 'listed' | 'malformed' | null
}

/** Is this a branch name a push could carry, and not something that was meant as more than one? */
function isBranchName(branch: string): boolean {
  // Each of these is a legal ref to git, so an entry holding one would name a
  // branch nobody has and protect nothing: a full ref (or one short of its
  // `refs/`) where a branch was asked for, `HEAD` for "the default branch", and
  // what a list or a shell is punctuated with. An opening `[` git refuses itself.
  if (branch === '' || branch === 'HEAD' || /^(refs|heads)\//.test(branch)) return false
  if (/[;|"'`\])}>]/.test(branch)) return false
  return git(['check-ref-format', `${HEADS}${branch}`]).status === 0
}

function repoName(name: string): string | null {
  try {
    const repoId = normalizeRepoId(name)
    // One `.git` is the client's suffix and is taken off; a name that ends in
    // another is not the repository any push arrives for.
    return repoId.endsWith('.git') ? null : repoId
  } catch {
    return null
  }
}

/** `null` when the setting is off. */
export function protectedBranchesFrom(raw: string | undefined): ProtectedBranches | null {
  if (raw === undefined || raw.trim() === '') return null

  const listed = new Map<string, Set<string>>()
  const wholeRepos = new Set<string>()
  let everything = false
  const errors: string[] = []
  const bad = (entry: string, repo: string | null) => {
    if (repo === null) everything = true
    else wholeRepos.add(repo)
    errors.push(
      `walgit: WALGIT_PROTECTED_BRANCHES entry ${JSON.stringify(entry)} is not <repository>:<branch>, ` +
        `so EVERY branch of ${repo === null ? 'EVERY repository' : `"${repo}"`} is protected until it is fixed`,
    )
  }

  const entries = raw.split(/[,\s]+/).filter(Boolean)
  if (entries.length === 0) bad(raw, null)
  for (const entry of entries) {
    const colon = entry.indexOf(':')
    const repo = colon === -1 ? null : repoName(entry.slice(0, colon))
    const branch = entry.slice(colon + 1)
    if (repo === null || branch.includes(':')) bad(entry, null)
    else if (!isBranchName(branch)) bad(entry, repo)
    else listed.set(repo, (listed.get(repo) ?? new Set()).add(branch))
  }

  return {
    summary: [
      ...(everything ? ['*:*'] : []),
      ...[...wholeRepos].map((repo) => `${repo}:*`),
      ...[...listed].flatMap(([repo, branches]) => [...branches].map((b) => `${repo}:${b}`)),
    ].join(','),
    errors,
    reasonFor(repoId, ref) {
      if (!ref.startsWith(HEADS)) return null
      if (listed.get(repoId)?.has(ref.slice(HEADS.length))) return 'listed'
      return everything || wholeRepos.has(repoId) ? 'malformed' : null
    },
  }
}

/**
 * The refusal for a caller that may not move protected branches and asked to
 * move `refs`, or `null` when none of them is protected. One or two `walgit:`
 * lines, without a trailing newline; `instead` is what the caller can do.
 */
export function protectedRefusal(
  protectedBranches: ProtectedBranches,
  repoId: string,
  refs: readonly string[],
  instead: string,
): string | null {
  const hit = refs.filter((ref) => protectedBranches.reasonFor(repoId, ref) !== null)
  if (hit.length === 0) return null
  const names = hit.map((ref) => `"${ref.slice(HEADS.length)}"`).join(', ')
  const what =
    hit.length === 1
      ? `${names} is a protected branch of "${repoId}", and this credential may not create, move or delete it`
      : `${names} are protected branches of "${repoId}", and this credential may not create, move or delete them`
  const why = hit.some((ref) => protectedBranches.reasonFor(repoId, ref) === 'malformed')
    ? ' (this server cannot read its list of protected branches, so it protects more than it names: tell its operator)'
    : ''
  return `walgit: refused: ${what}${why}.\nwalgit: ${instead}`
}
