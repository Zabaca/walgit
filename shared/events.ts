/**
 * The ref-event wire, and every decision it needs.
 *
 * A client that wants to know when a ref moves has no endpoint of its own — it
 * runs in a sandbox with no ingress — so the connection is outbound and stays
 * open, and walgit talks down it. That is the whole feature: one WebSocket, a
 * list of what you care about, and the current sha of each, followed by the new
 * sha every time one of them moves.
 *
 * Events are LATEST STATE, not a log. There is no cursor, no `since` and no
 * sequence number anywhere in this file, deliberately: a subscriber that
 * reconnects gets the current state in its handshake, which is the only answer
 * a client acting on "is my main current?" can use. Replay would be a second
 * source of truth beside `index.json`, and the Index already is one.
 *
 * Everything decidable lives here, pure: whether a credential is good, what a
 * `watch` message means, and which sockets an announcement reaches.
 * `worker/events-do.ts` is the shell that owns the sockets and makes none of
 * those decisions — which is why this file lives in `shared/` and is tested
 * from `src/` with the rest of the suite rather than behind a Workers runtime.
 * The paths, the grammars and the zero oid are `shared/protocol.ts`'s, because
 * the socket is not the only transport that validates a repository name.
 */

import { authorizedBy, constantTimeEquals, presentedCredential } from './credentials'
import { positiveNumber } from './policy'
import { PROPOSAL_ID, REF_NAME, REPO_ID, ZERO_OID } from './protocol'
import type { ScopedAccess } from './scoped-token'

/** One repository, and optionally the refs within it that matter. */
export interface WatchEntry {
  repo: string
  /** Omitted means every ref in that repository. */
  refs?: string[]
}

/** A ref at a moment. `sha: null` is a deletion — the ref is gone. */
export interface RefEvent {
  repo: string
  ref: string
  sha: string | null
  /**
   * The Proposals this move MERGED: their ids, when this ref is a branch whose
   * new tip a Proposal's tip became an ancestor of under this push
   * (docs/adr/0018).
   *
   * ABSENT when it merged none, and never an empty array: a subscriber asking
   * `merged?.length` should not have to tell "nothing landed" from "this
   * deployment does not do Proposals", because in both cases nothing landed.
   *
   * Still latest-state, and not a log (docs/adr/0009). It is a property of the
   * move — what became true when the ref got here — which a handshake
   * therefore cannot carry: nothing moved, so nothing merged. A subscriber that
   * was disconnected reads what is open from `GET /<name>.git/proposals`, which
   * recomputes it from ancestry and is the same answer.
   */
  merged?: string[]
}

/** The answer to a `watch`: current state, before any event can fire. */
export interface Handshake {
  ok: true
  refs: RefEvent[]
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string }

/**
 * How many watch entries and refs one message may carry.
 *
 * A cap rather than an unbounded list because one connection asking to watch
 * every repository on the host is the operator's problem, not the client's: the
 * handshake alone reads the Index once per repository named. Exported so the
 * refusal, the tests and any future advertisement of the limit all read the
 * same number.
 *
 * There is deliberately no wildcard beside these — no `repo: "*"`, no
 * `watch: "all"`. On a public deployment that would be a firehose of strangers'
 * pushes, and `REPO_ID` rejects `*` for the same reason a URL path does.
 */
export const MAX_WATCH_ENTRIES = 64
export const MAX_REFS_PER_ENTRY = 256

/**
 * How many sockets one Durable Object holds, and how many of them one source
 * may hold.
 *
 * The object is one for the whole deployment (`worker/events-do.ts`), every
 * announcement walks all of its sockets, and each socket costs memory and a
 * slot in that walk, so a client opening sockets without end is a cost every
 * other client pays. The defaults suit a subscriber that needs one socket (a
 * `watch` names up to `MAX_WATCH_ENTRIES` repositories): a source holding
 * `MAX_SOCKETS_PER_SOURCE` is leaking them, and the total bounds what the leak
 * can reach. A deployment whose subscribers all present one shared secret
 * raises the second (`socketLimitsFromEnv`).
 */
export const MAX_SOCKETS_TOTAL = 1000
export const MAX_SOCKETS_PER_SOURCE = 25

export interface SocketLimits {
  /** Sockets across every source. */
  total: number
  /** Sockets one source (`socketSourceOf`) may hold at once. */
  perSource: number
}

export const DEFAULT_SOCKET_LIMITS: SocketLimits = {
  total: MAX_SOCKETS_TOTAL,
  perSource: MAX_SOCKETS_PER_SOURCE,
}

/**
 * The limits a deployment configured (`WALGIT_MAX_EVENT_SOCKETS`,
 * `WALGIT_MAX_EVENT_SOCKETS_PER_SOURCE`), each falling back to its default
 * when unset, blank, fractional or non-positive: zero would refuse every
 * subscriber, and a typo must not silently become that.
 */
export function socketLimitsFromEnv(env: {
  WALGIT_MAX_EVENT_SOCKETS?: string
  WALGIT_MAX_EVENT_SOCKETS_PER_SOURCE?: string
}): SocketLimits {
  const whole = (raw: string | undefined): number | null => {
    const value = positiveNumber(raw)
    return value !== null && Number.isInteger(value) ? value : null
  }
  return {
    total: whole(env.WALGIT_MAX_EVENT_SOCKETS) ?? MAX_SOCKETS_TOTAL,
    perSource: whole(env.WALGIT_MAX_EVENT_SOCKETS_PER_SOURCE) ?? MAX_SOCKETS_PER_SOURCE,
  }
}

/**
 * Who a socket is counted against: what was VERIFIED about its opener, never
 * the header it sent.
 *
 * The header is the caller's to vary. One holder of one secret can send it as
 * `Bearer`, `bearer` or Basic under any username; one tenant can mint a fresh
 * scoped token per socket; and on a public deployment the edge checks no
 * credential at all, so a header there is whatever a stranger typed. Counting
 * headers would let any one of them open sockets up to the total and shut
 * every other subscriber out. So:
 *
 *   - a verified scoped token counts as its tenant (`sub`), or as its
 *     repository where the issuer names no tenant;
 *   - a deployment secret counts as that secret (a digest of it, so the
 *     secret itself is not copied onto the socket a second time), however it
 *     was spelled;
 *   - anything else is unverified, and counts as the address it came from.
 *     With no address to read, such sockets share one count.
 */
export async function socketSourceOf(input: {
  authorization: string | null
  /** The client's address as the platform reports it, never a header a client can set. */
  address: string | null
  /** The deployment's own secrets (`WALGIT_HTTP_TOKENS`). */
  tokens: readonly string[]
  /** What the credential verified as (`scopedAccessOf`). */
  scoped: ScopedAccess
}): Promise<string> {
  if (input.scoped.kind === 'scoped') {
    const { sub, repo } = input.scoped.claims
    return sub !== undefined && sub !== '' ? `tenant:${sub}` : `repository:${repo}`
  }
  const presented = presentedCredential(input.authorization ?? '')
  if (presented) {
    // Every secret is compared, so the answer takes the same time whichever
    // (if any) matched.
    let matched: string | null = null
    for (const token of input.tokens) {
      if (token !== '' && constantTimeEquals(token, presented)) matched = token
    }
    if (matched !== null) {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(matched))
      const hex = [...new Uint8Array(digest).subarray(0, 8)]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('')
      return `secret:${hex}`
    }
  }
  const address = (input.address ?? '').trim()
  return `address:${address === '' ? 'unknown' : address}`
}

/**
 * May a new socket be accepted, given the sources already holding one?
 *
 * Pure, so the rule is tested without a Workers runtime. `held` is one entry
 * per open socket: the source it was counted against (`socketSourceOf`).
 */
export function admitSocket(
  held: readonly string[],
  source: string,
  limits: SocketLimits = DEFAULT_SOCKET_LIMITS,
): { ok: true } | { ok: false; reason: 'full' | 'source' } {
  if (held.length >= limits.total) return { ok: false, reason: 'full' }
  let same = 0
  for (const other of held) if (other === source) same += 1
  if (same >= limits.perSource) return { ok: false, reason: 'source' }
  return { ok: true }
}

/**
 * May this request watch?
 *
 * Exactly the credential a read needs, and for the same reason: an event says
 * that a ref moved and what it moved to, which is a strict subset of what a
 * fetch of that repository hands over. A public deployment therefore has a
 * public stream — anything else would be a lock on the announcement of data
 * anyone may already clone.
 */
export function authorizeSubscribe(input: {
  authorization: string | null
  tokens: string[]
  isPublic: boolean
  /**
   * What this subscriber asked to watch, when it has asked yet.
   *
   * It has not at the upgrade — a `watch` message arrives on the socket after
   * it is open — so the deployment credential is the whole question there, and
   * the repositories are judged on the message that names them.
   */
  watch?: readonly WatchEntry[]
  /**
   * Per-repository read verdicts for the key this subscriber PROVED
   * (docs/adr/0013), from the container, which is the only half that can
   * verify a signature.
   *
   * Absent means this deployment gates no reads — every deployment until an
   * operator sets `WALGIT_PRIVATE_REPOS` — and the watch is judged exactly as
   * it always was. Present means every named repository must be answered
   * `true`: a verdict that did not arrive is not a verdict of yes.
   */
  readable?: Readonly<Record<string, boolean>>
}): boolean {
  if (!input.isPublic && !authorizedBy(input.authorization, input.tokens)) return false
  if (!input.watch || !input.readable) return true
  // Whole, never narrowed. A subscriber silently stripped of one repository
  // waits forever on a stream it believes it is on, which is the worse failure
  // — and the refusal is the same `unauthorized` a clone of it would get.
  const readable = input.readable
  return watchedRepos(input.watch).every((repo) => readable[repo] === true)
}

/**
 * May this caller announce?
 *
 * A separate secret from the read tokens, because the two answer different
 * questions: a read token says "you may see this repository", and this says
 * "you are walgit's own push path". Handing a subscriber the power to fabricate
 * events for a repository it can read would make the stream unusable as a
 * trigger for anything.
 */
export function authorizeAnnounce(authorization: string | null, secret: string): boolean {
  return secret !== '' && authorizedBy(authorization, [secret])
}

/**
 * What a client asked to watch.
 *
 * Rejected with a reason rather than ignored: a subscriber whose message was
 * dropped silently waits forever for events about a repository it never
 * successfully named, and looks — from the client side — exactly like a
 * repository nobody is pushing to.
 */
export function parseWatch(raw: string): Parsed<WatchEntry[]> {
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return { ok: false, error: 'message is not JSON' }
  }
  if (typeof body !== 'object' || body === null)
    return { ok: false, error: 'message is not an object' }

  const watch = (body as { watch?: unknown }).watch
  if (!Array.isArray(watch)) return { ok: false, error: 'expected a "watch" array' }
  if (watch.length === 0) return { ok: false, error: '"watch" is empty' }
  if (watch.length > MAX_WATCH_ENTRIES) {
    // Both numbers, because a client over the cap has to know how far over it
    // is to split its subscription — a bare limit makes it guess.
    return {
      ok: false,
      error: `at most ${MAX_WATCH_ENTRIES} watch entries, asked for ${watch.length}`,
    }
  }

  const entries: WatchEntry[] = []
  for (const item of watch) {
    if (typeof item !== 'object' || item === null)
      return { ok: false, error: 'watch entry is not an object' }
    const { repo, refs } = item as { repo?: unknown; refs?: unknown }
    if (typeof repo !== 'string' || !REPO_ID.test(repo)) {
      return {
        ok: false,
        error: `invalid repository name: ${JSON.stringify(repo ?? null)}`,
      }
    }
    if (refs === undefined) {
      entries.push({ repo })
      continue
    }
    if (!Array.isArray(refs)) return { ok: false, error: `"refs" for ${repo} is not an array` }
    if (refs.length > MAX_REFS_PER_ENTRY) {
      return {
        ok: false,
        error: `at most ${MAX_REFS_PER_ENTRY} refs per repository, asked for ${refs.length} on ${repo}`,
      }
    }
    for (const ref of refs) {
      if (typeof ref !== 'string' || !REF_NAME.test(ref)) {
        return {
          ok: false,
          error: `invalid ref: ${JSON.stringify(ref ?? null)}`,
        }
      }
    }
    entries.push({ repo, refs: [...(refs as string[])] })
  }
  return { ok: true, value: entries }
}

/**
 * One push, as the push path publishes it.
 *
 * `readersChanged` is the revocation signal (docs/adr/0013): the repositories
 * whose `refs/walgit/signers` this push moved, and therefore whose Reader List
 * may no longer name a key that is reading right now. It rides the
 * announcement rather than a second endpoint because it is the same event —
 * that ref moved — read for a second purpose, and because the Fan-out is the
 * only thing that can act on it.
 *
 * It is INTERNAL to the announce wire. Nothing derived from it appears in a
 * subscriber's handshake or in an event; what a revoked subscriber sees is its
 * socket closing, which ADR-0009's frozen wire already allows.
 */
export interface Announcement {
  events: RefEvent[]
  readersChanged: string[]
  /**
   * Repositories whose scoped tokens were revoked (docs/adr/0021), with the
   * tokens-valid-since instant now in force. A socket watching on a scoped
   * token for one of them, issued before it, is closed. Sent by the admin
   * revoke rather than a push, with no events; absent reads as empty.
   */
  tokensRevoked: TokensRevoked[]
}

/** One repository's revocation, as the admin revoke announces it. */
export interface TokensRevoked {
  repo: string
  /** ISO instant: scoped tokens for `repo` issued before it are refused. */
  since: string
}

/** The announcement the push path publishes, validated at the door. */
export function parseAnnounce(body: unknown): Parsed<Announcement> {
  if (typeof body !== 'object' || body === null)
    return { ok: false, error: 'body is not an object' }
  const events = (body as { events?: unknown }).events
  if (!Array.isArray(events)) return { ok: false, error: 'expected an "events" array' }
  const changed = (body as { readersChanged?: unknown }).readersChanged ?? []
  if (!Array.isArray(changed)) return { ok: false, error: '"readersChanged" is not an array' }
  for (const repo of changed) {
    // The same grammar the events go through, and for the same reason: a name
    // this door accepts and the rest of walgit refuses is a repository half
    // the service can see.
    if (typeof repo !== 'string' || !REPO_ID.test(repo)) {
      return {
        ok: false,
        error: `invalid repository name in "readersChanged": ${JSON.stringify(repo ?? null)}`,
      }
    }
  }

  const revokedRaw = (body as { tokensRevoked?: unknown }).tokensRevoked ?? []
  if (!Array.isArray(revokedRaw)) return { ok: false, error: '"tokensRevoked" is not an array' }
  const tokensRevoked: TokensRevoked[] = []
  for (const item of revokedRaw) {
    const { repo, since } = (item ?? {}) as { repo?: unknown; since?: unknown }
    if (typeof repo !== 'string' || !REPO_ID.test(repo)) {
      return {
        ok: false,
        error: `invalid repository name in "tokensRevoked": ${JSON.stringify(repo ?? null)}`,
      }
    }
    if (typeof since !== 'string' || !Number.isFinite(Date.parse(since))) {
      return { ok: false, error: `invalid "since" in "tokensRevoked" for ${repo}` }
    }
    tokensRevoked.push({ repo, since })
  }

  const parsed: RefEvent[] = []
  for (const item of events) {
    if (typeof item !== 'object' || item === null)
      return { ok: false, error: 'event is not an object' }
    const { repo, ref, sha, merged } = item as {
      repo?: unknown
      ref?: unknown
      sha?: unknown
      merged?: unknown
    }
    if (typeof repo !== 'string' || !REPO_ID.test(repo)) {
      return {
        ok: false,
        error: `invalid repository name: ${JSON.stringify(repo ?? null)}`,
      }
    }
    if (typeof ref !== 'string' || !REF_NAME.test(ref)) {
      return {
        ok: false,
        error: `invalid ref: ${JSON.stringify(ref ?? null)}`,
      }
    }
    if (sha !== null && (typeof sha !== 'string' || !/^[0-9a-f]{40,64}$/.test(sha))) {
      return { ok: false, error: `invalid sha for ${ref}` }
    }
    // The Proposal ids this move merged, judged by the same grammar the ref
    // they came from is: the Fan-out hands these to subscribers untouched, so
    // an id this door accepts is an id every watcher is told about.
    if (merged !== undefined) {
      if (!Array.isArray(merged)) return { ok: false, error: `"merged" for ${ref} is not an array` }
      for (const id of merged) {
        if (typeof id !== 'string' || !PROPOSAL_ID.test(id)) {
          return {
            ok: false,
            error: `invalid Proposal id for ${ref}: ${JSON.stringify(id ?? null)}`,
          }
        }
      }
    }
    parsed.push({
      repo,
      ref,
      sha,
      // Empty stays absent, as it is on the way out: one spelling of "nothing
      // merged" on the wire, whichever end wrote it.
      ...(Array.isArray(merged) && merged.length > 0 ? { merged: [...(merged as string[])] } : {}),
    })
  }
  return {
    ok: true,
    value: { events: parsed, readersChanged: [...(changed as string[])], tokensRevoked },
  }
}

/**
 * Does this subscription cover this ref?
 *
 * An entry with no `refs` covers the whole repository. That is not a
 * convenience: an agent watching a repository it did not create does not know
 * which branches exist, and enumerating them to subscribe would be the fetch
 * this feature exists to avoid.
 */
export function watchCovers(
  watch: readonly WatchEntry[],
  event: { repo: string; ref: string },
): boolean {
  return watch.some(
    (entry) =>
      entry.repo === event.repo && (entry.refs === undefined || entry.refs.includes(event.ref)),
  )
}

/** Every repository a subscription names — what the handshake has to look up. */
export function watchedRepos(watch: readonly WatchEntry[]): string[] {
  return [...new Set(watch.map((entry) => entry.repo))]
}

/**
 * The handshake: current state for everything watched.
 *
 * Connect and catch-up are one operation on purpose. A subscriber that had to
 * fetch first to learn where it stands would pay exactly the cost this feature
 * removes, and would have a window between the fetch and the subscription in
 * which a push is missed by both.
 *
 * A watched ref that does not exist is reported as `sha: null` only when the
 * client named it explicitly — the client asked about that ref, so "it is not
 * there" is an answer. A whole-repository watch lists what exists and invents
 * nothing.
 */
export function handshake(
  watch: readonly WatchEntry[],
  refsByRepo: Readonly<Record<string, Readonly<Record<string, string>>>>,
): Handshake {
  const refs: RefEvent[] = []
  for (const entry of watch) {
    const known = refsByRepo[entry.repo] ?? {}
    if (entry.refs === undefined) {
      for (const ref of Object.keys(known).sort())
        refs.push({ repo: entry.repo, ref, sha: known[ref]! })
      continue
    }
    for (const ref of entry.refs) refs.push({ repo: entry.repo, ref, sha: known[ref] ?? null })
  }
  return { ok: true, refs }
}

/**
 * The events a ref transaction publishes.
 *
 * git reports a deletion as an all-zeroes new oid; the wire says `null`,
 * because a client comparing shas should never have to know that the zero oid
 * is not a commit.
 */
export function eventsFromChanges(
  repo: string,
  // `oldOid` is accepted and ignored: callers hand this whole `RefChange`s
  // straight from the push path, and a parameter narrower than what they hold
  // would make every call site build a second object to drop one field.
  changes: readonly { ref: string; oldOid?: string; newOid: string }[],
  /**
   * What each moved ref merged, by ref name (`mergedProposals` in
   * `src/proposals.ts`). Handed in rather than computed here because it is an
   * ancestry walk against the Cache, and this file is the pure wire — and
   * empty, always, on a deployment not taking Proposals.
   */
  merged: Readonly<Record<string, string[]>> = {},
): RefEvent[] {
  return changes
    .filter((change) => REF_NAME.test(change.ref))
    .map((change) => {
      const ids = merged[change.ref]
      return {
        repo,
        ref: change.ref,
        sha: change.newOid === ZERO_OID ? null : change.newOid,
        ...(ids && ids.length > 0 ? { merged: [...ids] } : {}),
      }
    })
}

/** One message on the wire. Serialized in one place so its shape is one thing. */
export function encode(message: Handshake | RefEvent | { error: string }): string {
  return JSON.stringify(message)
}
