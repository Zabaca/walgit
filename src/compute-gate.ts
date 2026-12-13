/**
 * A gate on work a request can make expensive: how many may run at once, in
 * total and per source.
 *
 * The rate limits beside this file (`src/rate-limit.ts`) count PUSHES in a
 * window. They are the wrong tool for a compare: a review screen asks for one
 * each time it is opened, so a window sized for pushes would refuse ordinary
 * use, and a window sized for compares would let one source spend the CPU of
 * all of them at once. What bounds a compare is not how often it arrives but how
 * many are being computed together: one container, a fraction of a core, every
 * tenant.
 *
 * So the gate counts what is IN FLIGHT. `enter` takes a slot or says there is
 * none; a slot is released when the work ends, however it ends, and a release
 * called twice frees one slot, not two. A refusal is the caller's to speak as a
 * retryable status: nothing queues, because a queue here is held connections.
 *
 * A source the request cannot be attributed to (`null`) counts against the total
 * only. Pooling everything walgit cannot name into one per-source bucket would
 * make the first unattributable request throttle every other one: the choice
 * `src/rate-limit.ts` makes for the same reason.
 *
 * In memory, deliberately, as the rate limits are: a restart forgets it, and an
 * in-flight count that outlives its process is not a count of anything.
 */

import { positiveNumber } from '../shared/policy'

export interface ComputeGate {
  /**
   * Take a slot for `source`, or `null` when the total or that source's share is
   * full. The returned function releases it and is safe to call more than once.
   */
  enter(source: string | null): (() => void) | null
}

export interface ComputeGateLimits {
  /** Slots across every source. */
  total: number
  /** Slots one attributable source may hold at once. */
  perSource: number
}

export function createComputeGate(limits: ComputeGateLimits): ComputeGate {
  let inFlight = 0
  const bySource = new Map<string, number>()

  return {
    enter(source) {
      if (inFlight >= limits.total) return null
      if (source !== null && (bySource.get(source) ?? 0) >= limits.perSource) return null

      inFlight += 1
      if (source !== null) bySource.set(source, (bySource.get(source) ?? 0) + 1)

      let released = false
      return () => {
        if (released) return
        released = true
        inFlight -= 1
        if (source === null) return
        const left = (bySource.get(source) ?? 1) - 1
        if (left <= 0) bySource.delete(source)
        else bySource.set(source, left)
      }
    },
  }
}

/**
 * How many compares may be computed at once: six in all, two for one source.
 * git does not block the event loop while it works (`gitBoundedAsync`), but
 * every compare still spends the one container's CPU, and a review screen
 * opened by many people at once must not become a fork bomb.
 *
 * Two for one source because one review asks two things at once (the diff
 * and, where the deployment offers it, whether the branch merges). Six in all
 * so that two sources at their full share still leave a third its own: with a
 * total of twice the share, two busy tenants hold every slot and everyone
 * else is refused for as long as they keep asking. A smaller container lowers
 * the total; it should lower the share with it and keep that room.
 */
export const DEFAULT_COMPARE_LIMITS: ComputeGateLimits = { total: 6, perSource: 2 }

/**
 * The compare gate this process was configured with
 * (`WALGIT_MAX_CONCURRENT_COMPARES`, `WALGIT_MAX_CONCURRENT_COMPARES_PER_SOURCE`).
 * Unset, blank, fractional and non-positive all read as unset, for the reason
 * `positiveNumber` gives: zero would refuse every compare, and a typo must not
 * silently become that.
 */
export function compareLimitsFromEnv(
  env: Record<string, string | undefined> = process.env,
): ComputeGateLimits {
  return {
    total: whole(env.WALGIT_MAX_CONCURRENT_COMPARES) ?? DEFAULT_COMPARE_LIMITS.total,
    perSource:
      whole(env.WALGIT_MAX_CONCURRENT_COMPARES_PER_SOURCE) ?? DEFAULT_COMPARE_LIMITS.perSource,
  }
}

/**
 * How many archives (`op=archive`) may be built at once, in all and for one
 * source, when a deployment sets nothing. Lower than the compare's, because an
 * archive is HELD in memory up to its cap before it is answered (so a refusal
 * can be a status): three of them at the default 150 MiB is the most one
 * container should hold for downloads. Three and not two, so that two sources
 * at their share leave a third its own (`DEFAULT_COMPARE_LIMITS` says why).
 */
export const DEFAULT_ARCHIVE_LIMITS: ComputeGateLimits = { total: 3, perSource: 1 }

/**
 * The archive gate this process was configured with
 * (`WALGIT_MAX_CONCURRENT_ARCHIVES`, `WALGIT_MAX_CONCURRENT_ARCHIVES_PER_SOURCE`),
 * read as `compareLimitsFromEnv` reads the compare's.
 */
export function archiveLimitsFromEnv(
  env: Record<string, string | undefined> = process.env,
): ComputeGateLimits {
  return {
    total: whole(env.WALGIT_MAX_CONCURRENT_ARCHIVES) ?? DEFAULT_ARCHIVE_LIMITS.total,
    perSource:
      whole(env.WALGIT_MAX_CONCURRENT_ARCHIVES_PER_SOURCE) ?? DEFAULT_ARCHIVE_LIMITS.perSource,
  }
}

/** A whole, positive count, or `null` for anything else. */
function whole(raw: string | undefined): number | null {
  const value = positiveNumber(raw)
  return value !== null && Number.isInteger(value) ? value : null
}
