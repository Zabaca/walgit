/**
 * Deleting a whole repository — the only thing in walgit that destroys data on
 * purpose.
 *
 * Everything else that removes anything (`gc.ts`) removes only what is
 * provably unreferenced. This removes what IS referenced, which is why it
 * inherits that file's discipline rather than inventing a faster one:
 *
 *   - **Deferred, not immediate.** The first call tombstones the repository by
 *     writing a `deletion` marker into `index.json`; nothing is removed until a
 *     later call finds that marker's `collect_after` in the past. A clone that
 *     read the index a moment before the request is still downloading the packs
 *     it names, and cutting it off fails it with a missing object — the silent
 *     failure mode docs/adr/0007 ranks as risk #2.
 *   - **Record first, objects second.** Collection deletes `index.json` before
 *     it deletes anything the index names. A crash between the two leaves
 *     unreferenced objects under the WAL prefix — which is exactly what
 *     `findOrphans` discovers and `collectGarbage` reclaims. The reverse order
 *     would leave an index naming objects that are gone, which is a broken
 *     repository rather than a recoverable one.
 *   - **Dry run by default.** This is the operator surface for destruction, so
 *     the safe direction is to print.
 *
 * It takes a repo id and nothing else. Deciding WHICH repositories should go —
 * expiry — is a separate concern and a separate caller.
 */

import * as fs from 'node:fs'

import type { ObjectStore } from '../shared/store'
import { indexKey, repoPrefix, REVOCATION_PREFIX } from '../shared/keys'
import {
  SCOPED_TOKEN_LIFETIME_CEILING_SECONDS,
  SCOPED_TOKEN_SKEW_SECONDS,
} from '../shared/scoped-token'
import {
  laterInstant,
  loadIndex,
  readRevocationFloor,
  type WalIndex,
  writeRevocationFloor,
} from '../shared/wal-index'
import { commitIndex, updateIndex } from './wal-index'

/**
 * How long a repository sits tombstoned before its objects may be deleted.
 *
 * Its own knob rather than the collector's: compaction's grace covers the
 * slowest restore of a live repository, while this covers a clone of a
 * repository someone has decided to remove. The timescales are unrelated, and
 * tying them together would mean tuning one to fix the other.
 */
export const DEFAULT_DELETE_GRACE_MS = 60 * 60 * 1000

export function configuredDeleteGraceMs(env = process.env): number {
  const raw = Number(env.WALGIT_DELETE_GRACE_MS)
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_DELETE_GRACE_MS
}

export type DeleteStatus =
  /** Nothing under this repo's prefix and no index: there was nothing to do. */
  | 'absent'
  /**
   * The repository moved under the request — a push landed between the caller
   * deciding and this writing — and `stillDue` said it no longer should go, or
   * a collection lost its compare-and-swap. Nothing was written or removed.
   */
  | 'superseded'
  /** The marker was written (or would be); the grace period starts now. */
  | 'tombstoned'
  /** Already marked, still inside the grace period. Nothing was removed. */
  | 'retained'
  /** The grace period elapsed; the index and every object under it are gone. */
  | 'collected'

export interface RetainedObject {
  key: string
  /** Why this object is still here — the question an operator arrives with. */
  reason: string
}

export interface DeleteResult {
  repoId: string
  status: DeleteStatus
  /** Keys deleted, or — under a dry run — the keys that would be. */
  deleted: string[]
  /** Keys deliberately kept, each with the reason it was kept. */
  retained: RetainedObject[]
  /** When the objects become collectable. Absent for `absent`. */
  collectAfter?: string
  /** The cached bare repo removed from disk, when one was named and existed. */
  cacheRemoved?: string
  dryRun: boolean
}

export interface DeleteOptions {
  now?: () => Date
  graceMs?: number
  /**
   * Nothing is removed and no marker is written unless this is false. Dry run
   * is the default so `--yes` is a word the operator has to type.
   */
  dryRun?: boolean
  /** The bare repo on disk to remove once the log has let go of it. */
  dir?: string
  /** Who is asking: `'expiry'` writes a marker a push lifts (`RepoDeletion.by`). */
  by?: 'expiry'
  /**
   * Re-asked against the Index the marker would be written on. The caller
   * decided on an earlier read, and a push can land between that read and this
   * write — marking a repository its owner just pushed to would delete work
   * the push was acknowledged for. Absent means always due, which is an
   * operator's `walgit delete`.
   */
  stillDue?: (current: WalIndex) => boolean
  /** `false` when the caller prunes revocation floors itself (the sweep, once a run). */
  pruneFloors?: boolean
}

/**
 * Schedule a repository for deletion, or — once its grace period has elapsed —
 * carry that deletion out.
 *
 * Idempotent in both halves: asking twice inside the grace period does not
 * move `collect_after`, and asking twice after collection reports `absent`.
 */
export async function deleteRepo(
  store: ObjectStore,
  repoId: string,
  opts: DeleteOptions = {},
): Promise<DeleteResult> {
  const now = (opts.now ?? (() => new Date()))()
  const graceMs = opts.graceMs ?? configuredDeleteGraceMs()
  const dryRun = opts.dryRun !== false

  const [{ index, etag }, keys] = await Promise.all([
    loadIndex(store, repoId),
    store.list(repoPrefix(repoId)),
  ])

  // No index and nothing under the prefix: there is no repository here. This
  // is a no-op rather than an error because the caller that will drive this —
  // expiry — races with an operator doing the same thing by hand.
  if (etag === null && keys.length === 0) {
    return { repoId, status: 'absent', deleted: [], retained: [], dryRun }
  }

  // Objects without an index are already orphans by `orphans.ts`'s definition,
  // and reclaiming those is the collector's job, not this one's. Writing a
  // marker here would resurrect an `index.json` for a repository that has
  // none — the opposite of what was asked for.
  if (etag === null) {
    return {
      repoId,
      status: 'absent',
      deleted: [],
      retained: keys.map((key) => ({
        key,
        reason: 'no index.json — already an orphan, reclaimed by `walgit gc`',
      })),
      dryRun,
    }
  }

  const existing = index.deletion
  // An operator's delete wins over a mark the expiry sweep left. That mark is
  // a reading of idleness, which any push lifts (`liftExpiry` in `push.ts`)
  // and which leaves tokens good so the push can be made. Answering the
  // operator "already scheduled" on the strength of it would leave a delete
  // that the next push with an old token silently undoes. So the mark is
  // replaced with the operator's own (no `by`, its own grace period) and the
  // tokens end now, exactly as if the sweep had never marked it. A collection
  // already claimed, or already due, is left to finish.
  const operatorTakesOver = (mark: WalIndex['deletion']): boolean =>
    mark !== undefined &&
    mark.by === 'expiry' &&
    opts.by !== 'expiry' &&
    !mark.collecting_at &&
    Date.parse(mark.collect_after) > now.getTime()
  if (!existing || operatorTakesOver(existing)) {
    const collectAfter = new Date(now.getTime() + graceMs).toISOString()
    if (opts.stillDue && !opts.stillDue(index)) {
      return superseded(repoId, keys, dryRun, 'pushed to since it was judged idle')
    }
    if (!dryRun) {
      let lifted = false
      const committed = await updateIndex(store, repoId, (current): WalIndex => {
        // Re-read inside the mutation: a delete that raced another one must
        // keep the FIRST request's deadline, never restart the clock — and a
        // push that raced this one must not be marked at all.
        if (!current.deletion && opts.stillDue && !opts.stillDue(current)) {
          lifted = true
          return current
        }
        lifted = false
        return {
          ...current,
          // An operator deleting a repository ends its scoped tokens, whenever
          // they were issued, and the floor outlives the repository
          // (`revocationFloorKey`) so a name created again does not give them
          // back. Not for an expiry mark: a push lifts that one, and the
          // tokens that could make the push must still be good.
          ...(opts.by === 'expiry'
            ? {}
            : {
                tokens_valid_since: laterInstant(current.tokens_valid_since, now.toISOString()),
              }),
          // Kept when there already is one, so the FIRST request's deadline
          // stands; except the sweep's mark under an operator's delete.
          deletion:
            current.deletion && !operatorTakesOver(current.deletion)
              ? current.deletion
              : {
                  requested_at: now.toISOString(),
                  collect_after: collectAfter,
                  ...(opts.by ? { by: opts.by } : {}),
                },
        }
      })
      if (!committed.ok) {
        throw new Error(
          `walgit: delete for ${repoId} could not update the index; nothing was changed`,
        )
      }
      if (lifted) return superseded(repoId, keys, false, 'pushed to since it was judged idle')
      return {
        repoId,
        status: 'tombstoned',
        deleted: [],
        retained: keys.map((key) => ({
          key,
          reason: `scheduled for deletion after ${committed.index.deletion?.collect_after}`,
        })),
        collectAfter: committed.index.deletion?.collect_after,
        dryRun,
      }
    }
    return {
      repoId,
      status: 'tombstoned',
      deleted: [],
      retained: keys.map((key) => ({
        key,
        reason: `would be scheduled for deletion after ${collectAfter}`,
      })),
      collectAfter,
      dryRun,
    }
  }

  if (Date.parse(existing.collect_after) > now.getTime()) {
    return {
      repoId,
      status: 'retained',
      deleted: [],
      retained: keys.map((key) => ({
        key,
        reason: `inside the deletion grace period until ${existing.collect_after}`,
      })),
      collectAfter: existing.collect_after,
      dryRun,
    }
  }

  if (dryRun) {
    return {
      repoId,
      status: 'collected',
      deleted: keys,
      retained: [],
      collectAfter: existing.collect_after,
      dryRun,
    }
  }

  // Claim the collection under compare-and-swap on the Index this decision was
  // read from. Losing it means something wrote in between — most likely a push,
  // which may have lifted the mark — and the next sweep decides again. Winning
  // it means every later push is refused (`RepoDeletion.collecting_at`).
  const claimed = await commitIndex(
    store,
    { ...index, deletion: { ...existing, collecting_at: now.toISOString() } },
    etag,
  )
  if (!claimed.ok) {
    return superseded(repoId, keys, false, 'the index moved under the collection')
  }

  // The floor goes before the record: once the Index is gone nothing else
  // remembers which tokens were refused, and a write that fails here must stop
  // the collection rather than let the name come back with a clean slate. For
  // every collection, an expired repository's included: whoever takes the
  // name next must not inherit the tokens issued for this one.
  await writeRevocationFloor(
    store,
    repoId,
    laterInstant(index.tokens_valid_since, now.toISOString()),
  )
  // One floor is written per collection and none is ever needed for longer
  // than a token can live, so the old ones are cleared as new ones are made.
  // The sweep collects many repositories in a run and prunes once itself.
  if (opts.pruneFloors !== false) {
    await pruneRevocationFloors(store, { now }).catch((err) => {
      console.warn(`walgit: revocation floors not pruned: ${(err as Error).message}`)
    })
  }

  // The record goes first. From here on the objects are unreferenced, so a
  // crash at any point below leaves orphans the collector reclaims — never an
  // index naming an object that is gone.
  await store.delete(indexKey(repoId))
  const deleted = [indexKey(repoId)]
  for (const key of keys) {
    if (key === indexKey(repoId)) continue
    await store.delete(key)
    deleted.push(key)
  }

  // The disk is a cache and the log has just stopped describing it, so this is
  // last and its failure is not fatal to the deletion: a cache left behind is
  // reclaimable, whereas a half-deleted log is not.
  let cacheRemoved: string | undefined
  if (opts.dir && fs.existsSync(opts.dir)) {
    fs.rmSync(opts.dir, { recursive: true, force: true })
    cacheRemoved = opts.dir
  }

  return {
    repoId,
    status: 'collected',
    deleted,
    retained: [],
    collectAfter: existing.collect_after,
    cacheRemoved,
    dryRun,
  }
}

function superseded(repoId: string, keys: string[], dryRun: boolean, why: string): DeleteResult {
  return {
    repoId,
    status: 'superseded',
    deleted: [],
    retained: keys.map((key) => ({ key, reason: `${why} — nothing was changed` })),
    dryRun,
  }
}

/**
 * How long after its instant a revocation floor is kept: the longest a scoped
 * token can live under ANY configuration (`SCOPED_TOKEN_LIFETIME_CEILING_SECONDS`,
 * which the lifetime setting cannot exceed), plus the clock skew a token is
 * honoured for past `exp`, plus a day.
 *
 * Why that can never bring a revoked token back: a floor refuses tokens issued
 * before its instant. A token is only ever accepted if `exp - iat` is within
 * the ceiling, so one issued before the floor expired, on its own, no later
 * than the floor's instant plus the ceiling plus the skew. Past that there is
 * no token left for the floor to refuse, whatever the lifetime setting is
 * changed to later, because the ceiling is not a setting.
 */
export const REVOCATION_FLOOR_KEPT_MS =
  (SCOPED_TOKEN_LIFETIME_CEILING_SECONDS + SCOPED_TOKEN_SKEW_SECONDS) * 1000 + 24 * 60 * 60 * 1000

/**
 * Delete revocation floors nothing needs any more, so they do not accumulate
 * for the life of the bucket. Returns the names whose floor was removed.
 *
 * At most `maxReads` floors are read per call, starting from a random one, so
 * a call costs one LIST and a bounded number of reads however many there are,
 * and repeated calls reach them all.
 *
 * A floor is removed only when (1) it is older than `REVOCATION_FLOOR_KEPT_MS`
 * and (2) no Index exists for its name. The second is about a race, not about
 * need: the store has no conditional delete, so a floor read as old could be
 * rewritten by a collection of the same name just before this deletes it, and
 * the new instant would be lost. A collection needs an Index, so a name with
 * none cannot be mid-collection; for the loss to happen the name would have to
 * be created, deleted, and collected past its grace period inside the one
 * round trip between that check and the delete.
 */
export async function pruneRevocationFloors(
  store: ObjectStore,
  opts: { now?: Date; maxReads?: number } = {},
): Promise<string[]> {
  const now = (opts.now ?? new Date()).getTime()
  const maxReads = opts.maxReads ?? 25
  const keys = (await store.list(REVOCATION_PREFIX)).filter((key) => key.endsWith('.json'))
  const pruned: string[] = []
  const start = keys.length === 0 ? 0 : Math.floor(Math.random() * keys.length)
  for (let i = 0; i < Math.min(maxReads, keys.length); i++) {
    const key = keys[(start + i) % keys.length]!
    const repoId = key.slice(REVOCATION_PREFIX.length, -'.json'.length)
    let since: string | null
    try {
      since = await readRevocationFloor(store, repoId)
    } catch {
      // Malformed: kept. A floor that cannot be read is never read as "none".
      continue
    }
    if (since === null || Date.parse(since) + REVOCATION_FLOOR_KEPT_MS > now) continue
    if ((await store.get(indexKey(repoId))) !== null) continue
    await store.delete(key)
    pruned.push(repoId)
  }
  return pruned
}
