/**
 * Keeping the disk cache from filling the disk.
 *
 * The bare repositories under `reposDir` are a cache (docs/adr/0007): the log in
 * object storage is the source of truth, and a repository whose directory is
 * gone is rebuilt from it on next access. That is the normal restore path, not
 * a recovery. What nothing did was ever remove one. On the 8 GB disk of a
 * `standard-1` container a repository may be 250 MiB and a compaction briefly
 * doubles it, so a few dozen distinct active repositories fill it, and a full
 * disk fails every request for every tenant: the push that hits it is
 * unacknowledged (so it is safe), but so is everyone else's.
 *
 * So, when free space runs low, the repositories used longest ago are removed
 * until there is room. Three rules keep that safe:
 *
 *   - **Only idle ones.** A repository touched within `minIdleMs` is never a
 *     candidate, because the disk cannot say whether a request is working in it
 *     right now (a push is staged in its quarantine, a merge borrows its
 *     objects). Ten minutes is far past the longest push or merge the size caps
 *     and deadlines admit; a deployment that needs more room than the idle ones
 *     hold is out of disk, and says so (ENOSPC) rather than eating live work.
 *     A clone that streams for longer than the idle time is the one request it
 *     does not cover, which is why the idle time is a setting.
 *   - **Never the one being asked for.** The repository a request names is
 *     `keep`, whatever its age.
 *   - **Nothing but the cache.** A directory is removed whole, and only a
 *     directory named `<repo id>.git` directly under `reposDir`. Anything else
 *     in there is left alone.
 *
 * "Used" is a marker file touched on every access (`touchUsed`), not the
 * directory's own mtime, which git moves for reasons that have nothing to do
 * with a request.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { USED_MARKER } from '../shared/container-snapshot'

/** Free space to keep on the cache's disk: 1 GiB, of the 8 GB a container has. */
export const DEFAULT_MIN_FREE_BYTES = 1024 * 1024 * 1024

/** How long a repository must have gone unused to be a candidate: ten minutes. */
export const DEFAULT_MIN_IDLE_MS = 10 * 60_000

/** Record that `dir` was just asked for. Never throws: a marker is not worth a request. */
export function touchUsed(dir: string, at: number = Date.now()): void {
  try {
    const marker = path.join(dir, USED_MARKER)
    const when = new Date(at)
    try {
      fs.utimesSync(marker, when, when)
    } catch {
      fs.writeFileSync(marker, '')
      fs.utimesSync(marker, when, when)
    }
  } catch {
    // The disk is full or the directory is going away; either way the caller
    // has bigger things to meet and this is the least of them.
  }
}

/** When `dir` was last asked for, in ms; a repository with no marker is as old as its mtime. */
function lastUsed(dir: string): number {
  try {
    return fs.statSync(path.join(dir, USED_MARKER)).mtimeMs
  } catch {
    try {
      return fs.statSync(dir).mtimeMs
    } catch {
      return 0
    }
  }
}

/** Free bytes on the filesystem holding `dir`, or `null` where the platform cannot say. */
export function freeBytesOf(dir: string): number | null {
  try {
    const stats = fs.statfsSync(dir)
    return Number(stats.bavail) * Number(stats.bsize)
  } catch {
    return null
  }
}

export interface RoomOptions {
  /** The directory holding `<repo id>.git` directories. */
  reposDir: string
  /** Free space to restore. */
  minFreeBytes?: number
  /** A repository used more recently than this is never removed. */
  minIdleMs?: number
  /** The repository being asked for, by directory name (`alpha.git`). Never removed. */
  keep?: string
  now?: () => number
  /** Injected so the policy is testable without filling a disk. */
  freeBytes?: (dir: string) => number | null
  /** Injected for the same reason. */
  remove?: (dir: string) => void
}

export interface RoomResult {
  /** The directory names removed, oldest first. */
  evicted: string[]
  /** Free bytes afterwards, `null` where unknown. */
  freeBytes: number | null
}

/**
 * Make room if there is not enough, and say what it removed.
 *
 * A no-op (one `statfs`) when free space is above the floor, which is the
 * steady state, so it is cheap enough to ask on a request path.
 */
export function ensureCacheRoom(options: RoomOptions): RoomResult {
  const minFree = options.minFreeBytes ?? DEFAULT_MIN_FREE_BYTES
  const minIdle = options.minIdleMs ?? DEFAULT_MIN_IDLE_MS
  const now = (options.now ?? Date.now)()
  const free = options.freeBytes ?? freeBytesOf
  const remove =
    options.remove ?? ((dir: string) => fs.rmSync(dir, { recursive: true, force: true }))

  let available = free(options.reposDir)
  // Where the platform cannot say, nothing is removed: guessing would delete
  // live caches to relieve a pressure nobody measured.
  if (available === null || available >= minFree) return { evicted: [], freeBytes: available }

  let names: string[]
  try {
    names = fs.readdirSync(options.reposDir)
  } catch {
    return { evicted: [], freeBytes: available }
  }
  const candidates = names
    .filter((name) => name.endsWith('.git') && name !== options.keep)
    .map((name) => ({ name, dir: path.join(options.reposDir, name) }))
    .filter(({ dir }) => {
      try {
        return fs.statSync(dir).isDirectory()
      } catch {
        return false
      }
    })
    .map((entry) => ({ ...entry, used: lastUsed(entry.dir) }))
    .filter((entry) => now - entry.used >= minIdle)
    .sort((a, b) => a.used - b.used)

  const evicted: string[] = []
  for (const candidate of candidates) {
    if (available !== null && available >= minFree) break
    try {
      remove(candidate.dir)
      evicted.push(candidate.name)
    } catch {
      continue
    }
    available = free(options.reposDir)
  }
  return { evicted, freeBytes: available }
}

/** The floor and the idle time this process was configured with. */
export function roomOptionsFromEnv(
  env: Record<string, string | undefined> = process.env,
): Pick<RoomOptions, 'minFreeBytes' | 'minIdleMs'> {
  const positive = (raw: string | undefined): number | undefined => {
    const n = Number(raw)
    return raw !== undefined && Number.isFinite(n) && n > 0 ? n : undefined
  }
  const seconds = positive(env.WALGIT_CACHE_MIN_IDLE_SECONDS)
  return {
    minFreeBytes: positive(env.WALGIT_CACHE_MIN_FREE_BYTES),
    minIdleMs: seconds === undefined ? undefined : seconds * 1000,
  }
}
