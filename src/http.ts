/**
 * The smart-HTTP seam.
 *
 * A `(Request) => Promise<Response>` handler, so the whole HTTP front door —
 * auth, routing, and delegation to `git http-backend` — is observable without a
 * socket or a git process. The backend runner is injected for the same reason.
 *
 * Smart-HTTP is the only transport walgit serves. It is also the one every
 * client already has: CI jobs, ephemeral agent sandboxes and `git clone` inside
 * a container hold a token long before they hold an identity of any other kind.
 */

import {
  BLOB_MAX_BYTES,
  COMPARE_MAX_DIFF_BYTES,
  COMPARE_MAX_FILES,
  cleanPath,
  defaultBranch,
  OID,
  readmeEntry,
  resolveRef,
  splitRefPath,
  type Commit,
  type Comparison,
  type TreeEntry,
} from '../shared/browse'
import { parseAdmittedKeys } from '../shared/admitted-keys'
import { capabilitiesFrom, type Capabilities } from '../shared/capabilities'
import { authorizedBy, presentedKeyName, presentedSignature } from '../shared/credentials'
import {
  scopeRefusal,
  scopeTargetOf,
  scopedAccessOf,
  type ScopedAccess,
  type ScopedClaims,
} from '../shared/scoped-token'
import {
  ADMIN_REPOS_HTTP,
  BASIC_CHALLENGE,
  BROWSE_PATH,
  MERGE_PATH,
  CHALLENGE_PATH,
  EXPIRE_PATH,
  HEALTH_PATH,
  INTERNAL_HEADER,
  PROPOSALS_HTTP,
  PROVENANCE_PATH,
  READ_CHALLENGE_SCHEME,
  READ_VERDICT_PATH,
  REFS_PATH,
  MOVE_PROTECTED_ENV,
  PUSHER_ENV,
  REFUSE_ENV,
  REJECT_HEADER,
  SERVED_HEADER,
  SMART_HTTP,
  type ContainerRejectKind,
} from '../shared/protocol'
import {
  createComputeGate,
  DEFAULT_ARCHIVE_LIMITS,
  DEFAULT_COMPARE_LIMITS,
  type ComputeGateLimits,
} from './compute-gate'
import {
  MAX_MERGE_BODY_BYTES,
  parseMergeRequest,
  type Mergeability,
  type MergeOps,
  type MergeResult,
} from './merge'
import { MAX_SEED_BYTES, parseRevoke, parseSeed, type AdminOps } from './admin'
import { revokedMessage, tokenRevoked } from '../shared/token-revocation'
import { emptyReadResponse } from './empty-read'
import { renderInstructions } from '../shared/instructions'
import { acceptedNonces, readAllowed, readChallengeNonce, renderReadChallenge } from './private'
import type { ProposalListing } from './proposals'
import {
  countsNewRepos,
  createSourceLimiter,
  rateLimitsEnforced,
  rateLimitsOf,
  type RateSource,
} from './rate-limit'
import type { ResolvedRepo } from './repo'
import { resolveRepo } from './repo'
import { letInValue, type LetIn } from './signers'
import type { Claim, Provenance } from '../shared/wal-index'

export type BackendRequest = {
  repo: ResolvedRepo
  /** The path git http-backend sees, e.g. `/alpha.git/info/refs`. */
  pathInfo: string
  request: Request
  /**
   * Extra environment for THIS request's backend, over the process's own.
   *
   * One thing travels this way today: `WALGIT_REFUSE`, the per-source refusal
   * `pre-receive` speaks (`src/rate-limit.ts`). It is a per-request channel
   * because the verdict is per-request — the handler is the only layer that
   * sees the source the edge attributed the push to, and a hook is a process
   * git spawns three levels down, where a header does not reach.
   */
  env?: Record<string, string>
}

/** How one expiry sweep runs — see `decideExpiry`'s `collectOnly`. */
export type SweepOptions = { collectOnly: boolean }

export type HttpHandlerDeps = {
  reposDir: string
  /** Accepted credentials. A request must present one of these. */
  tokens: string[]
  /**
   * Serve every request with no credential at all — the public instance, where
   * writes are open and there is therefore nothing for a credential to prove.
   *
   * Explicit on purpose: an EMPTY `tokens` list does NOT mean public. A
   * deployment that loses its secret would then be indistinguishable from one
   * that chose to be open, and the failure direction is unrecoverable — once
   * strangers have pushed to an accidentally public instance there is no
   * undoing it. So the two must be configured separately, and the combination
   * of neither is refused outright (see below).
   */
  public?: boolean
  ensureRepo: (repo: ResolvedRepo) => ResolvedRepo
  /**
   * Bring the local cache in line with the log before serving. Optional only so
   * the routing can be tested without a store; a deployment without it serves
   * whatever this node's disk happens to hold.
   */
  syncRepo?: (repo: ResolvedRepo) => Promise<unknown>
  runBackend: (req: BackendRequest) => Promise<Response>
  /**
   * What `GET /` tells an agent about this instance
   * (`shared/capabilities.ts`), so the page can never promise a rule the
   * deployment does not enforce. Optional so the routing can be tested without
   * one; a handler given none advertises nothing at all, which is the safe
   * direction for a document about what is offered.
   */
  capabilities?: Capabilities
  /**
   * How many compares may be computed at once, in all and for one source
   * (`src/compute-gate.ts`). Optional: a handler given none uses the defaults.
   */
  compareLimits?: ComputeGateLimits
  /**
   * The largest `op=archive` answer, in gzip bytes (`WALGIT_MAX_ARCHIVE_BYTES`),
   * and how many archives may be built at once. Optional: a handler given
   * neither uses `DEFAULT_MAX_ARCHIVE_BYTES` and `DEFAULT_ARCHIVE_LIMITS`.
   */
  maxArchiveBytes?: number
  archiveLimits?: ComputeGateLimits
  /**
   * Run one expiry sweep. Optional: an instance that is not given one simply
   * does not answer the endpoint, which is what a deployment with no timer in
   * front of it should do.
   *
   * The sweep lives out here rather than on a timer inside the container
   * because the container sleeps when idle — an internal `setInterval` would
   * stop firing at exactly the moment there is nothing keeping it awake, which
   * is exactly when there are idle repositories to collect. The deployment's
   * Cron Trigger wakes it instead (`worker/index.ts`).
   */
  sweep?: (opts: SweepOptions) => Promise<unknown>
  /**
   * The Index's ref state for one repository — what a ref-event subscriber's
   * handshake is answered with (`worker/events-do.ts`).
   *
   * Read from `index.json` rather than from the bare repo on disk, because the
   * Index is the source of truth and the disk is a cache: answering from the
   * cache would tell a subscriber where this node happens to stand, which is
   * exactly the stale answer the whole design exists to avoid. Optional, so an
   * instance with no store — or no event stream — simply does not answer.
   */
  readRefs?: (repoId: string) => Promise<Record<string, string>>
  /**
   * What the Index records about who wrote one repository: the push provenance
   * — ref → the Signer that moved it, and when (docs/adr/0011) — and the Signer
   * List that repository holds, when it holds one (docs/adr/0012). Read from
   * the Index for the same reason `readRefs` is: the Index is where a push
   * records both, and the disk holds no copy of either.
   *
   * One reader for both because they are one object read answering one
   * endpoint. Two readers would double an Index fetch to answer a single
   * request, and would let a caller wire one and forget the other.
   *
   * Optional like every other reader here, and absent means the endpoint does
   * not exist rather than answering an empty map — an instance with no store
   * has no authoritative answer, and inventing "nobody signed anything" out of
   * a missing log is the one wrong answer this feature can give.
   */
  readProvenance?: (repoId: string) => Promise<ProvenanceRead>
  /**
   * The Proposals one repository holds, with `merged` already derived
   * (docs/adr/0018).
   *
   * The derivation is the caller's because it needs two things this module
   * deliberately has none of: the Index, and a synced Cache to ask
   * `merge-base --is-ancestor` of. `src/server.ts` is where those meet, and
   * `listProposals` (`src/proposals.ts`) is the pure part of it.
   *
   * Optional like every other reader here, and absent means the endpoint does
   * not exist rather than answering an empty list — an instance with no store
   * has no authoritative answer, and "this repository has no Proposals" is
   * exactly the wrong thing to invent out of a missing log.
   */
  readProposals?: (repoId: string) => Promise<ProposalListing[]>
  /**
   * What a browse of one repository reads (`shared/browse.ts`): the Index, for
   * the refs the pages are built from, and the Cache, for one level of a tree.
   *
   * One group rather than two sibling options, like `privateReads` below and
   * for the same reason: the two are worthless apart. The Index read alone
   * could name refs and never open a directory; the tree read alone would have
   * to ask the Cache which refs exist, which is exactly the answer a disposable
   * cache may not give (docs/adr/0007).
   *
   * Optional, and absent means the endpoint does not exist rather than
   * answering emptily — a deployment with no store has no Index to read, and
   * "this repository holds no refs" invented out of a missing log is a page
   * that says a repository is empty when the log says otherwise.
   */
  browse?: BrowseReads
  /**
   * Read gating for Private repositories (docs/adr/0026), or `undefined` for a
   * deployment that does none — which is every deployment until an operator
   * sets `WALGIT_PRIVATE_REPOS`.
   *
   * One group rather than four sibling options, because the four are worthless
   * apart: a seed with no Claim reader would gate nothing while advertising a
   * challenge, and a Claim reader with no verifier would refuse everyone. Half
   * a gate is the failure this shape makes unrepresentable.
   */
  privateReads?: PrivateReads
  /**
   * `WALGIT_ADMITTED_KEYS`, verbatim (docs/adr/0032). Blank, absent, or set on
   * a public server, it changes nothing. Set otherwise, a token is judged by
   * its own grant and never by a repository's lists, and a key is let in where
   * `capabilities.admittedKeys` is on and `privateReads` is wired.
   */
  admittedKeys?: string
  /**
   * The clock the per-source window is measured on, injectable so a test can
   * stand still inside one or step over its edge (`src/rate-limit.ts`).
   */
  now?: () => number
  /**
   * `WALGIT_TOKEN_PUBLIC_KEYS`, verbatim (`shared/scoped-token.ts`,
   * docs/adr/0021). Absent or blank means scoped tokens are off and every
   * credential is judged exactly as before.
   */
  scopedTokenKeys?: string
  /**
   * The longest scoped-token lifetime accepted, in seconds
   * (`WALGIT_TOKEN_MAX_LIFETIME_SECONDS`). Absent means the default, 30 days.
   */
  scopedTokenMaxLifetimeSeconds?: number
  /** The clock scoped tokens are checked against; injectable for tests. */
  tokenNow?: () => number
  /**
   * A repository's tokens-valid-since instant from its Index, or `null`
   * (`shared/token-revocation.ts`). A scoped token issued before it is refused
   * 401. Absent without a store, where there is no Index to revoke in.
   */
  tokensValidSince?: (repoId: string) => Promise<string | null>
  /**
   * Create, delete and measure one repository over HTTP (`src/admin.ts`),
   * answered only to the admin credential. Absent without a store — there is
   * no Index to claim a name in or to measure — and then the routes do not
   * exist, as they do not on a deployment with no `tokens` at all.
   */
  admin?: AdminOps
  /**
   * Merge one branch into another on request (`src/merge.ts`, docs/adr/0022).
   * The route exists only where the capabilities say `merge` AND this is
   * wired — absent without a store, where there is no Index to compare-and-swap
   * on — so with `WALGIT_MERGE` unset it is a 404.
   */
  merge?: MergeOps
}

/** Everything the Private gate needs, present or absent as a whole. */
export type PrivateReads = {
  /** `WALGIT_PRIVATE_REPOS`. The nonce is derived from it. */
  seed: string
  /**
   * The Claim the Index holds for one repository, or `undefined` when it holds
   * none. Read from the Index rather than from the disk for the same reason
   * `readRefs` is: the ref is authoritative and the cache is a cache, and
   * serving a repository on a stale copy of its Reader List is exactly the
   * revocation that does not take.
   */
  readClaim: (repoId: string) => Promise<Claim | undefined>
  /**
   * The secret the edge presents when it asks for a read verdict on a
   * subscriber's behalf (`READ_VERDICT_PATH`) — `WALGIT_EVENTS_TOKEN`, or
   * `undefined` on a deployment with no event stream, where nothing would ask
   * and the route should not exist.
   *
   * The announce secret rather than a fourth one, because it already means
   * exactly this: "this is walgit's own edge, not a client". A verdict route a
   * client could reach would be an oracle for who may read what.
   */
  announceSecret?: string | undefined
  /**
   * Verify an SSH signature over `message` in the `walgit-read` namespace and
   * name the key that made it, or `null`.
   *
   * Injected exactly as the push-certificate verifier is, so the routing above
   * is testable without a subprocess — and so the one place that spawns
   * `ssh-keygen` stays one place (`src/ssh-signature.ts`).
   */
  verifyRead: ReadVerifier
  /** The clock, injectable so a test can stand still inside a window. */
  now?: () => number
}

/** Everything a browse reads, present or absent as a whole. */
export type BrowseReads = {
  /**
   * The Index facts a browse needs — the full ref state and when the last push
   * landed — or `null` when the log holds no Index for this name.
   *
   * `null` is the whole reason this is not `readRefs`: a repository with no
   * Index and one whose Index holds no refs are different answers here. The
   * first is a name nobody has pushed to, which is a 404 and must create
   * nothing; the second is a repository, and gets a page.
   */
  readIndex: (repoId: string) => Promise<BrowseIndex | null>
  /**
   * One level of the tree at `rev`:`path` on the Cache, or `null` when that
   * path is not a directory there.
   *
   * Takes the already-ensured, already-synced repository rather than a name,
   * because the ordering is the handler's: nothing may reach the Cache until
   * the Index has said the repository exists.
   */
  listTree: (repo: ResolvedRepo, rev: string, path: string) => Promise<TreeEntry[] | null>
  /**
   * What git knows about one path at one ref WITHOUT reading it: its object id
   * and its size, or `null` when that path is not a blob there.
   *
   * Separate from `readBlob` deliberately, and the separation is the cap: the
   * handler asks the size first and only then decides whether the bytes may be
   * read at all (`BLOB_MAX_BYTES`). One reader that did both would have the
   * file in memory before anyone could refuse it.
   */
  statBlob: (
    repo: ResolvedRepo,
    rev: string,
    path: string,
  ) => Promise<{ oid: string; size: number } | null>
  /**
   * The bytes of one blob, as bytes.
   *
   * Not a string: a repository holds whatever was pushed to it, and decoding
   * before the NUL sniff would turn a PNG into replacement characters that
   * sniff as text. The handler decides what, if anything, to decode.
   */
  readBlob: (repo: ResolvedRepo, rev: string, path: string) => Promise<Uint8Array | null>
  /**
   * One page of history walking back from `rev`, or from `before` when the
   * reader is paging. `null` when the Cache cannot walk it.
   *
   * The limit is the caller's rather than the reader's for the same reason the
   * blob cap is: it is a bound on work this request may do, and the handler is
   * where a request's bounds are stated.
   */
  listCommits: (
    repo: ResolvedRepo,
    rev: string,
    before: string | null,
    limit: number,
  ) => Promise<Commit[] | null>
  /**
   * The head against its merge base with the base (three-dot), within the
   * bounds given, with both sides peeled to the commits it was read at; `null`
   * when the Cache cannot resolve one of the two, `'unrelated'` when they share
   * no history, and `'too-large'` when it cannot be computed inside the bounds.
   *
   * Optional, unlike the four readers above it: a deployment wired without one
   * answers `op=compare` with the 404 every absent read gets, rather than every
   * wiring of a browse having to grow one at once.
   */
  compare?: (
    repo: ResolvedRepo,
    base: string,
    head: string,
    limits: { maxFiles: number; maxDiffBytes: number; timeoutMs: number; signal?: AbortSignal },
  ) => Promise<
    (Comparison & { peeled: { base: string; head: string } }) | 'unrelated' | 'too-large' | null
  >
  /**
   * Would `head` merge cleanly into `base`? The squash merge's own test,
   * stopped before anything is built (`checkMergeable` in `src/merge.ts`):
   * computed in a throwaway repository, never a ref or an object written into
   * the Cache. `null` when the Cache holds no such commit, `'unrelated'` when
   * the two share no history, `'too-large'` past the budget. Optional for the
   * reason `compare` is: a wiring without one answers `op=mergeable` with a 404.
   */
  mergeable?: (
    repo: ResolvedRepo,
    base: string,
    head: string,
    limits: { timeoutMs: number; signal?: AbortSignal },
  ) => Promise<Mergeability | 'unrelated' | 'too-large' | null>
  /**
   * One commit's tree as a `tar.gz` with no wrapper folder (`archiveRev` in
   * `src/browse.ts`), within the bounds given; `null` when the Cache cannot
   * resolve `rev` to a commit, `{ refused }` for a tree that must not be
   * unpacked. Optional for the reason `compare` is: a wiring without one
   * answers `op=archive` with a 404.
   */
  archive?: (
    repo: ResolvedRepo,
    rev: string,
    limits: { maxBytes: number; timeoutMs: number; signal?: AbortSignal },
  ) => Promise<
    | { bytes: Uint8Array; commit: string }
    | { refused: string }
    | 'too-large'
    | 'timed-out'
    | 'failed'
    | null
  >
}

/** What a browse reads out of one Index. */
export type BrowseIndex = {
  refs: Record<string, string>
  lastPush: string | null
  /** The repository has a Signer List, so a claimed window may apply. */
  claimed?: boolean
}

/** Verify a `walgit-read` signature over a message; name the key, or `null`. */
export type ReadVerifier = (message: string, signature: string) => string | null

/** What `GET /_walgit/provenance` answers with, before it is serialized. */
export type ProvenanceRead = {
  provenance: Record<string, Provenance>
  /** Absent for an unclaimed repository, which is most of them. */
  claim?: Claim
}

/**
 * Refuse, and say which kind of refusal it was.
 *
 * The kind is `ContainerRejectKind` rather than a free string because the
 * Worker in front counts refusals by kind and cannot derive one from a status
 * code several refusals share (`shared/telemetry.ts`). A kind this process
 * invented and the Worker did not know would land in its `other` bucket,
 * silently, which is exactly the drift the shared vocabulary exists to stop.
 */
function reject(
  status: number,
  kind: ContainerRejectKind,
  body: string,
  headers: HeadersInit = {},
): Response {
  const merged = new Headers(headers)
  merged.set(REJECT_HEADER, kind)
  return new Response(body, { status, headers: merged })
}

const UNAUTHORIZED = () =>
  // git prompts for a credential only when challenged in this scheme, so the
  // header is what makes `git clone https://…` work interactively at all.
  reject(401, 'unauthorized', 'unauthorized\n', {
    'www-authenticate': BASIC_CHALLENGE,
  })

const NOT_FOUND = () => reject(404, 'not-found', 'not found\n')

/**
 * A 503's body: what the caller can act on, with the detail kept for the log.
 *
 * The message of whatever threw is the object store's or the filesystem's
 * (an endpoint, a bucket, a path), and a tenant asking for its own repository
 * has no use for any of them. The operator reads them here.
 */
function fault(context: string, err: unknown): string {
  if (!process.env.WALGIT_QUIET) {
    console.error(`walgit: ${context}: ${(err as Error)?.message ?? String(err)}`)
  }
  return `walgit: ${context}; try again in a moment\n`
}

/**
 * A JSON answer, with the newline every other body here ends in.
 *
 * `no-store` because every browse answer is derived from where refs point
 * RIGHT NOW: a cached copy is a directory listing for a branch that has since
 * moved, and on a Private name it is a page served after a revocation. The edge
 * puts its own cache header on the page it renders from this
 * (`shared/browse.ts`), where the rule is about a document a browser holds
 * rather than about the log.
 */
const json = (body: unknown): Response =>
  new Response(`${JSON.stringify(body)}\n`, {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })

/**
 * How many commits one history page holds.
 *
 * Fifty, like the tree's one level: a bound on work done on the request path in
 * the one container that is also serving pushes. A reader who wants the whole
 * history clones it — that is what walgit is.
 */
const LOG_PAGE = 50

/**
 * Does this compare want the unified diff alone, as text, rather than JSON?
 *
 * `?format=diff`, or an `Accept` that prefers `text/x-diff` or `text/plain` to
 * `application/json` by q-value — so `*\/*`, which is what curl and a default
 * fetch send, keeps the JSON answer, and a client listing both at the same
 * weight (axios's `application/json, text/plain, *\/*`) is a JSON client.
 */
function wantsDiffText(request: Request, url: URL): boolean {
  if (url.searchParams.get('format') === 'diff') return true
  let textQ = 0
  let jsonQ = 0
  for (const range of (request.headers.get('accept') ?? '').split(',')) {
    const [type = '', ...params] = range.split(';').map((part) => part.trim().toLowerCase())
    const qParam = params.find((param) => param.startsWith('q='))
    const q = qParam === undefined ? 1 : Number(qParam.slice(2))
    if (!Number.isFinite(q)) continue
    if (type === 'text/x-diff' || type === 'text/plain') textQ = Math.max(textQ, q)
    if (type === 'application/json') jsonQ = Math.max(jsonQ, q)
  }
  return textQ > 0 && textQ > jsonQ
}

/**
 * How long one compare may run git for, in all: ten seconds.
 *
 * Every git call here is synchronous in the one process that also serves
 * pushes, so this is the longest a compare can hold that process. A comparison
 * that needs longer is refused (503), and is one to run against a clone.
 */
const COMPARE_TIMEOUT_MS = 10_000

/**
 * The largest archive `op=archive` will answer when the deployment sets no
 * `WALGIT_MAX_ARCHIVE_BYTES`: 150 MiB of gzip. A larger one is refused 413;
 * a repository that size is one to clone, not to download in one response.
 */
export const DEFAULT_MAX_ARCHIVE_BYTES = 150 * 1024 * 1024

/**
 * How long one archive may run git for, in all: sixty seconds. Longer than a
 * compare's ten because an archive reads every blob of a tree rather than the
 * difference between two; past it the answer is a 503 to retry, not a cut-off
 * tarball.
 */
const ARCHIVE_TIMEOUT_MS = 60_000

/**
 * One blob, as bytes, with the type its CONTENT earns and never its name.
 *
 * This is the security property of the whole web view, stated in one place. A
 * repository holds whatever was pushed to it, and walgit serves it from the
 * same origin as every other walgit page — so a pushed `index.html` returned as
 * `text/html` is stored XSS against the deployment, and a pushed `.js` served
 * as a script is worse. Nothing here looks at the extension:
 *
 *   - text (no NUL byte) → `text/plain; charset=utf-8`, with `nosniff` so a
 *     browser that would have guessed HTML from the bytes does not;
 *   - anything else → `application/octet-stream` as an attachment, which a
 *     browser saves rather than opens.
 *
 * `no-store` for the reason every other browse answer has it: the bytes are
 * whatever the ref points at right now, and on a Private name a cached copy is
 * a file served after a revocation.
 */
function rawBlob(bytes: Uint8Array, path: string, binary: boolean): Response {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const headers: Record<string, string> = {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    // A raw file is somebody's source, not a document to index — and on a
    // credentialed deployment not one a crawler can read at all.
    'x-robots-tag': 'noindex',
  }
  if (binary) {
    headers['content-type'] = 'application/octet-stream'
    // The quotes are the whole grammar here, and `cleanPath` has already
    // refused every segment walgit will not carry — but a name may still hold a
    // quote or a newline, and either would end the header early. Both are
    // stripped rather than escaped: this is a suggested filename, and a browser
    // falling back to the URL's last segment is a fine outcome.
    const safe = name.replace(/["\\\r\n]/g, '')
    headers['content-disposition'] = `attachment; filename="${safe}"`
  } else {
    headers['content-type'] = 'text/plain; charset=utf-8'
  }
  // `slice()` rather than `bytes.buffer`, and the copy is the point: what
  // `spawnSync` returns is a Node `Buffer`, which for a small payload is a VIEW
  // into a shared pool — handing over its underlying buffer would ship the rest
  // of that pool (another repository's bytes among it) at the wrong length.
  // `slice` is a copy into an exactly-sized buffer, which is the one thing
  // `BodyInit` can be handed without a claim about the allocator.
  return new Response(bytes.slice().buffer as ArrayBuffer, { headers })
}

/**
 * The Claim a repository is treated as holding when its real one cannot be
 * read: Private, and nobody is listed.
 *
 * The failure direction is what makes this the only defensible default. Reading
 * "no Reader List" out of an Index we could not reach would serve a Private
 * repository to a stranger, which is unrecoverable; reading it as locked costs
 * a reader a retry while the store is down.
 */
const LOCKED: Claim = { signers: [], readers: [], ts: '' }

/**
 * What a handler wired without capabilities says it offers: nothing.
 *
 * The empty environment read through the one derivation, rather than an object
 * literal — a hand-written "all off" would be a second place a capability has
 * to be remembered, which is the whole defect `shared/capabilities.ts` exists
 * to remove.
 */
const ADVERTISES_NOTHING = capabilitiesFrom({})

/**
 * Stamp a response as walgit's own. Rebuilt rather than mutated because a
 * Response's headers are immutable once constructed — the body is passed
 * through by reference, so a streamed clone is not buffered to do this.
 */
export function stamp(response: Response): Response {
  const stamped = new Response(response.body, response)
  stamped.headers.set(SERVED_HEADER, '1')
  return stamped
}

export function createHttpHandler(deps: HttpHandlerDeps): (req: Request) => Promise<Response> {
  if (!deps.public && deps.tokens.length === 0) {
    // Fail closed. With no tokens every comparison fails, so the instance would
    // serve nothing but 401s while looking, from the client side, exactly like
    // a wrong credential — hours of debugging for a config that is simply
    // absent. Refusing here means the misconfiguration is reported once, at
    // boot, in the words of the thing that is missing.
    throw new Error(
      'walgit: no tokens configured and public mode is off — refusing to serve (set tokens, or opt in to public mode explicitly)',
    )
  }

  const route = createRouter(deps)
  return async (request) => stamp(await route(request))
}

function createRouter(deps: HttpHandlerDeps): (req: Request) => Promise<Response> {
  const priv = deps.privateReads

  /** The server asks for a credential and was given keys to admit (docs/adr/0032). */
  const keyed = !deps.public && (deps.admittedKeys ?? '').trim() !== ''
  /** The keys let in: none unless everything a key's read rests on is there. */
  const admitted: ReadonlySet<string> =
    keyed && priv && deps.capabilities?.admittedKeys
      ? parseAdmittedKeys(deps.admittedKeys).keys
      : new Set()

  /**
   * The admitted key this request PROVED, or `null`.
   *
   * The name in the header is looked up first, so a stranger cannot make the
   * server run the verifier. After that only the key the verifier names counts.
   */
  function admittedKeyOf(request: Request): string | null {
    const authorization = request.headers.get('authorization')
    const named = presentedKeyName(authorization ?? '')
    if (!priv || named === null || !admitted.has(named)) return null
    const proved = provedFingerprint(priv, authorization)
    return proved !== null && admitted.has(proved) ? proved : null
  }

  /**
   * May this admitted key make this request? `null` when it may: a read of one
   * repository whose Signer List or Reader List names it, or a push to such a
   * repository or to a name nobody has, which the hooks then judge
   * (`src/signers.ts`). Everything else is a 403, and a repository it may not
   * read is refused in one set of words, so the answer does not tell which
   * names there are. A push is refused already here, because the refs git asks
   * for first are a read.
   */
  async function refuseKey(
    key: string,
    request: Request,
    url: URL,
  ): Promise<Response | null> {
    const refused = (message: string) => reject(403, 'unauthorized', `walgit: ${message}\n`)
    const target = scopeTargetOf(request.method, url.pathname, url.search)
    if (target.kind !== 'repo') {
      return refused('a key reads and pushes a repository that names it, and is not accepted here')
    }
    if (target.write && url.pathname === MERGE_PATH) {
      return refused('a key does not merge; merge with a token')
    }
    let claim: Claim | undefined
    let free = false
    try {
      // `.git` is added so that exactly one is taken off again: `target.repo`
      // is already the id the routes below serve, and stripping it a second
      // time would judge one repository and serve another.
      const { repoId } = resolveRepo(deps.reposDir, `${target.repo}.git`)
      claim = await priv!.readClaim(repoId)
      // A name nobody has takes a push. With nothing to ask, none is free.
      if (!claim && target.write && deps.readRefs) {
        free = Object.keys(await deps.readRefs(repoId)).length === 0
      }
    } catch {
      claim = LOCKED
    }
    if (free || claim?.signers.includes(key) || claim?.readers?.includes(key)) return null
    return refused('this key may not read that repository; no list there names it')
  }

  /**
   * What one source may spend in a window, or `null` on the deployments that
   * bound nothing — which is every deployment until an operator sets a limit.
   *
   * Built ONCE per handler rather than per request: the window is the state,
   * and a limiter constructed per request would remember nothing and refuse
   * nobody. The capabilities are the ones this instance advertises, so the page
   * cannot state a rate limit the push path does not hold.
   */
  const rateLimits = rateLimitsOf(deps.capabilities ?? ADVERTISES_NOTHING)
  const limiter = rateLimitsEnforced(rateLimits) ? createSourceLimiter(rateLimits, deps.now) : null
  // Held here for the same reason as the limiter: a gate built per request would
  // count one request and refuse nobody.
  const compareGate = createComputeGate(deps.compareLimits ?? DEFAULT_COMPARE_LIMITS)
  const archiveGate = createComputeGate(deps.archiveLimits ?? DEFAULT_ARCHIVE_LIMITS)
  const maxArchiveBytes =
    deps.maxArchiveBytes !== undefined && deps.maxArchiveBytes > 0
      ? Math.floor(deps.maxArchiveBytes)
      : DEFAULT_MAX_ARCHIVE_BYTES

  /**
   * Does this push bring a name into existence?
   *
   * From the INDEX, for the reason every other question here is: the disk is a
   * cache and a cold node's empty directory is not evidence. A repository that
   * holds no ref is a name being created, which is the same reading
   * `emptyReadResponse` makes one branch below — pushing is what brings a name
   * into existence, so "holds a ref" is the question and "the directory exists"
   * is not.
   *
   * Asked only where a limit needs the answer, and an Index that cannot be read
   * answers `false`: a store outage must not invent a creation refusal for a
   * repository that has existed for a month.
   */
  async function creatingName(repoId: string): Promise<boolean> {
    if (!countsNewRepos(rateLimits) || !deps.readRefs) return false
    try {
      return Object.keys(await deps.readRefs(repoId)).length === 0
    } catch {
      return false
    }
  }

  /**
   * Refuse this read, or don't — the Private gate, for all three reads
   * (docs/adr/0026).
   *
   * `null` means serve it. A `Response` is the challenge, and it is a 401
   * carrying the current nonce rather than a 404: answering "no such
   * repository" would hide a name that ownership already made public, and
   * would break every credential helper, which keys on the 401.
   *
   * The verdict itself is `readAllowed` — one pure function, the same one for
   * the clone, the fetch and the provenance read, so there is no second
   * authorization model to keep in agreement with the first.
   */
  async function refuseRead(
    request: Request,
    url: URL,
    claim: Claim | undefined,
  ): Promise<Response | null> {
    // On a server that admits keys the lists were asked about a key at the
    // front gate, and a token is judged by its own grant (docs/adr/0032).
    if (!priv || keyed) return null
    if (!claim?.readers) return null
    const presented = provedFingerprint(priv, request.headers.get('authorization'))
    if (readAllowed({ enabled: true, claim, presented })) return null
    const nonce = readChallengeNonce(priv.seed, priv.now?.() ?? Date.now())
    // TWO challenges, and the Basic one is not decoration: git speaks the
    // schemes curl knows, and a 401 offering only `walgit-ssh` is one git
    // reports as `Authentication failed` without ever asking a credential
    // helper for a password. The Read Challenge is what a reader ANSWERS —
    // the nonce is in it — and `Basic` is what makes git willing to carry the
    // answer. Two header lines rather than one comma-joined value, because
    // the nonce's `=` inside a comma-separated list is where parsers differ.
    return reject(401, 'unauthorized', renderReadChallenge(publicOrigin(request, url)), [
      ['www-authenticate', BASIC_CHALLENGE],
      ['www-authenticate', `${READ_CHALLENGE_SCHEME} nonce=${nonce}`],
    ])
  }

  /**
   * One browse, in the order the rules demand (`shared/browse.ts`).
   *
   * The ORDER is the whole of it, and it is why this lives at the handler
   * rather than behind one reader: the Index says whether the name exists, the
   * Claim says whether this reader may see it, and only then may the Cache be
   * touched at all. `ensureRepo` CREATES a directory, so a browse that reached
   * it before the Index had answered would bring a name into existence by
   * reading it — the defect `src/empty-read.ts` exists to prevent on the git
   * path, arriving by a different door.
   */
  async function browse(
    reads: BrowseReads,
    request: Request,
    url: URL,
    claims: ScopedClaims | null,
  ): Promise<Response> {
    let resolved: ResolvedRepo
    try {
      resolved = resolveRepo(deps.reposDir, url.searchParams.get('repo') ?? '')
    } catch {
      // A name walgit would not serve is a 404, exactly as it is on the git
      // path — indistinguishable from a missing one, deliberately.
      return NOT_FOUND()
    }

    // The Private gate FIRST, before the Index this endpoint reads: a refusal
    // must not depend on whether the name exists, or the challenge itself
    // becomes an oracle for which Private names a deployment holds.
    if (priv) {
      let claim: Claim | undefined
      try {
        claim = await priv.readClaim(resolved.repoId)
      } catch {
        claim = LOCKED
      }
      const refused = await refuseRead(request, url, claim)
      if (refused) return refused
    }

    let index: BrowseIndex | null
    try {
      index = await reads.readIndex(resolved.repoId)
    } catch (err) {
      // Refused rather than answered empty, for the reason the Proposal read
      // is: a repository reported as holding no refs, read out of an Index we
      // could not reach, is a wrong answer a reader cannot tell from a right
      // one.
      return reject(503, 'unavailable', fault('the repository index could not be read', err))
    }
    // No Index is a name nobody has pushed to. 404, and nothing created.
    if (!index) return NOT_FOUND()

    const refs = Object.keys(index.refs)
      .toSorted()
      .map((name) => ({ name, oid: index.refs[name]! }))
    const head = defaultBranch(index.refs)
    const common = {
      repo: resolved.repoId,
      defaultBranch: head,
      refs,
      lastPush: index.lastPush,
      claimed: index.claimed === true,
    }

    const op = url.searchParams.get('op')
    if (op === 'refs') return json(common)
    if (op === 'compare') return compare(reads, request, url, resolved, index.refs, common, claims)
    if (op === 'archive') return archive(reads, request, url, resolved, index.refs, claims)
    if (op === 'mergeable') return mergeable(reads, request, url, resolved, common, claims)
    if (op !== 'tree' && op !== 'blob' && op !== 'raw' && op !== 'log') return NOT_FOUND()

    // The history cursor, checked before anything else this request would do.
    // A full oid or nothing: an abbreviation, a rev-parse expression and an
    // option-shaped string are all refused here rather than resolved on the
    // Cache, for the reason a ref is (`shared/browse.ts`). 400 rather than the
    // 404 every other refusal here gets, because unlike a ref or a path this
    // is not a thing that might have existed — a malformed cursor is a
    // malformed request, and a reader paging by hand should be told so.
    const before = url.searchParams.get('before')
    if (before !== null && !OID.test(before)) {
      return reject(400, 'invalid', 'walgit: a history cursor is a full object id\n')
    }

    // A ref and a path, from the one run-together remainder the browse URL
    // carries — or from the two parameters an API caller may send instead,
    // which resolve exactly the same way.
    const requested = url.searchParams.get('ref') ?? ''
    const rawPath = url.searchParams.get('path')
    let at: { ref: string; path: string } | null
    if (requested === '') {
      // No ref named: the default branch, and a repository with no branch is a
      // page with no tree rather than a refusal — it exists, it is just empty.
      // A file and a download have nothing to be empty ABOUT, so those are the
      // 404 a missing path always is.
      if (head === null) {
        if (op === 'tree') return json({ ...common, ref: '', path: '', entries: [] })
        if (op === 'log') return json({ ...common, ref: '', commits: [], next: null })
        return NOT_FOUND()
      }
      at = { ref: head, path: rawPath ?? '' }
    } else if (rawPath === null) {
      at = splitRefPath(index.refs, requested)
    } else {
      const ref = resolveRef(index.refs, requested)
      at = ref === null ? null : { ref, path: rawPath }
    }
    // A ref that is neither an Index key nor a full oid. Not resolved against
    // the Cache and not passed to git: 404.
    if (!at) return NOT_FOUND()

    // A path walgit will not carry is a 404, exactly as an unknown ref and an
    // unroutable name are: "there is no such directory here" is the honest
    // answer, and a refusal kind of its own would be a distinction a reader
    // could use to tell a rejected shape from an absent one.
    const path = cleanPath(at.path)
    if (path === null) return NOT_FOUND()

    const repo = deps.ensureRepo(resolved)
    if (deps.syncRepo) {
      try {
        await deps.syncRepo(repo)
      } catch (err) {
        // Serving a tree from a Cache we could not verify against the log would
        // show a directory that may already have been superseded. Refuse, as
        // the git path does.
        return reject(
          503,
          'unavailable',
          fault('the repository could not be checked against the log', err),
        )
      }
    }

    // The oid the ref stands at, or the oid the reader named. Everything below
    // reads the Cache AT that revision rather than at a name, so a ref moving
    // between two reads of one page cannot show half of each.
    const rev = index.refs[at.ref] ?? at.ref

    if (op === 'log') {
      const commits = await reads.listCommits(repo, rev, before, LOG_PAGE)
      // A ref the Cache cannot walk — a cursor naming an object it does not
      // hold, most often. 404, as an absent ref is.
      if (commits === null) return NOT_FOUND()
      return json({
        ...common,
        ref: at.ref,
        commits,
        // A full page is the only thing that implies another one. The cursor is
        // the last commit SHOWN, which the next page re-reads and drops — one
        // duplicate row's worth of work to avoid naming an object the reader
        // has not been shown.
        next: commits.length < LOG_PAGE ? null : (commits[commits.length - 1]?.oid ?? null),
      })
    }

    if (op === 'blob' || op === 'raw') {
      // The size FIRST, from git's object header and not from the content: a
      // file over the cap must never reach this process's memory.
      const stat = await reads.statBlob(repo, rev, path)
      // Not a blob at this ref — a directory, or nothing. 404, as everything
      // absent here is.
      if (stat === null) return NOT_FOUND()

      // Raw has no cap. It is the answer FOR a file too big to render, and it
      // is the same read a clone of the same repository would do anyway.
      if (op === 'blob' && stat.size > BLOB_MAX_BYTES) {
        return json({
          ...common,
          ref: at.ref,
          path,
          size: stat.size,
          text: null,
          binary: false,
          oversize: true,
        })
      }

      const bytes = await reads.readBlob(repo, rev, path)
      if (bytes === null) return NOT_FOUND()
      const binary = bytes.includes(0)

      if (op === 'raw') return rawBlob(bytes, path, binary)
      return json({
        ...common,
        ref: at.ref,
        path,
        size: stat.size,
        // A binary file has no text to show, and decoding it would invent one.
        text: binary ? null : new TextDecoder().decode(bytes),
        binary,
        oversize: false,
      })
    }

    const entries = await reads.listTree(repo, rev, path)
    // git has no empty tree, so "no entries" is the absence rather than an
    // empty directory: the path is not a directory at this ref.
    if (entries === null) return NOT_FOUND()

    // The README, at the ROOT only — a README is what a repository says about
    // itself, and one in `src/` is a note about that directory rather than a
    // second front page. It is read under the same cap as any other file, and
    // a binary or oversized one is simply not shown.
    let readme: { name: string; text: string } | undefined
    const wanted = path === '' ? readmeEntry(entries) : null
    if (wanted && (wanted.size ?? 0) <= BLOB_MAX_BYTES) {
      const bytes = await reads.readBlob(repo, rev, wanted.name)
      if (bytes && !bytes.includes(0)) {
        readme = { name: wanted.name, text: new TextDecoder().decode(bytes) }
      }
    }

    return json({ ...common, ref: at.ref, path, entries, ...(readme ? { readme } : {}) })
  }

  /**
   * `op=compare`: the head against its merge base with the base, three-dot.
   *
   * Reached only from `browse`, after the Private gate and the Index — so a
   * compare is read under exactly the rules every other browse read is, and a
   * name nobody has pushed to is still the 404 that creates nothing. Both refs
   * resolve the way a browse ref does: an Index key (prefix optional) or a full
   * oid, and nothing else reaches git.
   */
  async function compare(
    reads: BrowseReads,
    request: Request,
    url: URL,
    resolved: ResolvedRepo,
    refs: Record<string, string>,
    common: Record<string, unknown>,
    claims: ScopedClaims | null,
  ): Promise<Response> {
    if (!reads.compare) return NOT_FOUND()
    const baseName = url.searchParams.get('base') ?? ''
    const headName = url.searchParams.get('head') ?? ''
    // 400, not 404: a compare that names no side is a malformed request rather
    // than one about a ref that might have existed.
    if (baseName === '' || headName === '') {
      return reject(400, 'invalid', 'walgit: a compare names both a base and a head\n')
    }
    const base = resolveRef(refs, baseName)
    const head = resolveRef(refs, headName)
    if (base === null || head === null) return NOT_FOUND()
    const baseOid = refs[base] ?? base
    const headOid = refs[head] ?? head

    // A slot, before the Cache is touched: rematerialising a repository from the
    // log is as much of this request's cost as the diff. Refused rather than
    // queued, a queue here is held connections, and spoken as a 429 the
    // client can retry, with the same sentence for the total and the share.
    const source = rateSourceOf(request, claims)
    const release = compareGate.enter(
      source === null
        ? null
        : source.per === 'tenant'
          ? `tenant:${source.sub}`
          : `address:${source.address}`,
    )
    if (release === null) {
      return reject(
        429,
        'unavailable',
        'walgit: too many comparisons are being computed right now; retry in a moment\n',
        { 'retry-after': '2' },
      )
    }

    let result: Awaited<ReturnType<NonNullable<BrowseReads['compare']>>>
    try {
      const repo = deps.ensureRepo(resolved)
      if (deps.syncRepo) {
        try {
          await deps.syncRepo(repo)
        } catch (err) {
          return reject(
            503,
            'unavailable',
            fault('the repository could not be checked against the log', err),
          )
        }
      }

      result = await reads.compare(repo, baseOid, headOid, {
        maxFiles: COMPARE_MAX_FILES,
        maxDiffBytes: COMPARE_MAX_DIFF_BYTES,
        timeoutMs: COMPARE_TIMEOUT_MS,
        // A client that disconnects stops git and frees its slot at once,
        // instead of holding both for the rest of the budget.
        signal: request.signal,
      })
    } finally {
      release()
    }
    // An oid the Cache does not hold: absent, as an unknown ref is.
    if (result === null) return NOT_FOUND()
    // Refused rather than answered partially: past the deadline there is no
    // honest partial answer — the totals are the first thing computed after
    // the merge base, and a list with no totals is a list nobody can trust.
    if (result === 'too-large') {
      return reject(
        503,
        'unavailable',
        'walgit: this comparison is too large to compute on the request path — clone the repository to compare it locally\n',
      )
    }
    if (result === 'unrelated') {
      return reject(
        400,
        'invalid',
        `walgit: ${baseName} and ${headName} share no history, so there is no merge base to compare against\n`,
      )
    }

    const { peeled, ...comparison } = result
    if (wantsDiffText(request, url)) {
      return new Response(comparison.diff, {
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
          'x-robots-tag': 'noindex',
          // The one fact the JSON carries that the text cannot.
          'x-walgit-truncated': comparison.truncated ? 'true' : 'false',
          'x-walgit-merge-base': comparison.mergeBase,
        },
      })
    }
    return json({
      ...common,
      // The COMMITS compared, peeled: an annotated tag's Index entry is the
      // tag object, which is not what a reviewer diffed.
      base: { ref: base, oid: peeled.base },
      head: { ref: head, oid: peeled.head },
      ...comparison,
    })
  }

  /**
   * `op=mergeable`: would the commit `head` merge cleanly into the commit
   * `base`? The question a review screen asks before anyone presses Merge.
   *
   * A READ, so it is an op of the browse endpoint rather than of the merge
   * path: it moves no ref and writes no object into the Cache
   * (`checkMergeable`), so a `read` token may ask it, and it is gated by every
   * rule a browse is: the Private gate and the Index above it, a name nobody
   * pushed to the 404 that creates nothing.
   *
   * Both sides are FULL commit ids, never ref names: the caller stores the
   * answer against the exact pair it names, and a ref resolved here could
   * have moved between the caller reading it and this check.
   *
   * Bounded as a compare, by the SAME gate (the two are the same kind of
   * on-demand git work on the one container, and a client asking both for one
   * review must not get twice the share), and by the compare's ten-second
   * budget. NOT charged against the per-source push window a merge is: nothing
   * is pushed, and a re-check of every open branch after a push to main must
   * not spend the pushes of the tenant that made it.
   */
  async function mergeable(
    reads: BrowseReads,
    request: Request,
    url: URL,
    resolved: ResolvedRepo,
    common: Record<string, unknown>,
    claims: ScopedClaims | null,
  ): Promise<Response> {
    if (!reads.mergeable) return NOT_FOUND()
    const base = url.searchParams.get('base') ?? ''
    const head = url.searchParams.get('head') ?? ''
    if (!OID.test(base) || !OID.test(head)) {
      return reject(
        400,
        'invalid',
        'walgit: a mergeability check names both a base and a head, each a full commit id\n',
      )
    }

    const source = rateSourceOf(request, claims)
    const release = compareGate.enter(
      source === null
        ? null
        : source.per === 'tenant'
          ? `tenant:${source.sub}`
          : `address:${source.address}`,
    )
    if (release === null) {
      return reject(
        429,
        'unavailable',
        'walgit: too many comparisons are being computed right now; retry in a moment\n',
        { 'retry-after': '2' },
      )
    }

    let result: Awaited<ReturnType<NonNullable<BrowseReads['mergeable']>>>
    try {
      const repo = deps.ensureRepo(resolved)
      if (deps.syncRepo) {
        try {
          await deps.syncRepo(repo)
        } catch (err) {
          return reject(
            503,
            'unavailable',
            fault('the repository could not be checked against the log', err),
          )
        }
      }
      try {
        result = await reads.mergeable(repo, base, head, {
          timeoutMs: COMPARE_TIMEOUT_MS,
          // As a compare: a client that disconnects frees its slot at once.
          signal: request.signal,
        })
      } catch (err) {
        return reject(
          503,
          'unavailable',
          fault('the mergeability check could not be completed', err),
        )
      }
    } finally {
      release()
    }
    if (result === null) return NOT_FOUND()
    if (result === 'too-large') {
      return reject(
        503,
        'unavailable',
        'walgit: this merge is too large to check on the request path; merge it in a clone to see\n',
      )
    }
    if (result === 'unrelated') {
      return reject(
        400,
        'invalid',
        'walgit: the base and the head share no history, so there is no merge to check\n',
      )
    }
    return json({ ...common, ...result })
  }

  /**
   * `op=archive`: one commit's tree as a `tar.gz`, with no wrapper folder.
   *
   * Reached only from `browse`, so it is read under every rule a browse is:
   * the deployment credential or a scoped token for THIS repository (`read`
   * or `write`; another repository's is refused 403 before this), the Private
   * gate, and an Index that must exist. `ref` resolves the way a browse ref
   * does: an Index key (prefix optional) or a full oid, and nothing else
   * reaches git. Bounded like a compare: a slot in its own gate keyed by
   * tenant (429 when full), a time budget (503), and a byte cap (413).
   */
  async function archive(
    reads: BrowseReads,
    request: Request,
    url: URL,
    resolved: ResolvedRepo,
    refs: Record<string, string>,
    claims: ScopedClaims | null,
  ): Promise<Response> {
    if (!reads.archive) return NOT_FOUND()
    const requested = url.searchParams.get('ref') ?? ''
    if (requested === '') {
      return reject(400, 'invalid', 'walgit: an archive names the ref it is of\n')
    }
    const ref = resolveRef(refs, requested)
    if (ref === null) return NOT_FOUND()
    const rev = refs[ref] ?? ref

    const source = rateSourceOf(request, claims)
    const release = archiveGate.enter(
      source === null
        ? null
        : source.per === 'tenant'
          ? `tenant:${source.sub}`
          : `address:${source.address}`,
    )
    if (release === null) {
      return reject(
        429,
        'unavailable',
        'walgit: too many archives are being built right now; retry in a moment\n',
        { 'retry-after': '5' },
      )
    }

    let result: Awaited<ReturnType<NonNullable<BrowseReads['archive']>>>
    try {
      const repo = deps.ensureRepo(resolved)
      if (deps.syncRepo) {
        try {
          await deps.syncRepo(repo)
        } catch (err) {
          return reject(
            503,
            'unavailable',
            fault('the repository could not be checked against the log', err),
          )
        }
      }
      result = await reads.archive(repo, rev, {
        maxBytes: maxArchiveBytes,
        timeoutMs: ARCHIVE_TIMEOUT_MS,
        // A client that disconnects stops git and frees its slot (and the
        // memory the archive was being held in) at once.
        signal: request.signal,
      })
    } finally {
      release()
    }
    if (result === null) return NOT_FOUND()
    if (result === 'too-large') {
      return reject(
        413,
        'size-cap',
        `walgit: this archive is larger than ${maxArchiveBytes} bytes; clone the repository instead\n`,
      )
    }
    // About the tree, not about this attempt: a 4xx, so nothing retries it.
    if (typeof result === 'object' && 'refused' in result) {
      return reject(422, 'invalid', `walgit: this commit cannot be archived: ${result.refused}\n`)
    }
    if (result === 'timed-out' || result === 'failed') {
      return reject(
        503,
        'unavailable',
        result === 'failed'
          ? 'walgit: this archive could not be built; retry in a moment\n'
          : 'walgit: this archive could not be built in time; retry in a moment, or clone the repository\n',
      )
    }
    // `gitBoundedAsync` hands back its own exactly-sized buffer, so this is not
    // a view into a shared pool (contrast `rawBlob`) and is sent without a copy:
    // a second copy would double what the gate above is sized to hold.
    const { bytes } = result
    const body =
      bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? (bytes.buffer as ArrayBuffer)
        : (bytes.slice().buffer as ArrayBuffer)
    return new Response(body, {
      headers: {
        'content-type': 'application/gzip',
        'content-length': String(bytes.byteLength),
        'content-disposition': `attachment; filename="${resolved.repoId}-${result.commit}.tar.gz"`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-robots-tag': 'noindex',
        // The commit archived, peeled, what a caller deploys and records.
        'x-walgit-commit': result.commit,
      },
    })
  }

  /**
   * One admin request, already authenticated. The verbs are the routes:
   * POST creates, DELETE deletes, GET of `/usage` measures, and anything else
   * on the prefix is a 404 rather than a 405 — the same answer every path
   * walgit does not serve gets.
   */
  async function administer(
    admin: AdminOps,
    request: Request,
    name: string,
    suffix: string | undefined,
  ): Promise<Response> {
    // Not a browser's business. The admin 401 offers Basic, so a browser that
    // was once given the credential would attach it to a form posted from any
    // site; a server-to-server caller sends no `Origin` and no `Sec-Fetch-Site`,
    // so refusing both costs it nothing and closes that door.
    if (request.headers.has('origin') || request.headers.get('sec-fetch-site') === 'cross-site') {
      return reject(403, 'unauthorized', 'walgit: the admin routes are not for browsers\n')
    }
    // A body, when there is one, is JSON, and JSON is what a cross-origin form
    // cannot send without a preflight this server does not answer.
    if (request.method === 'POST') {
      const type = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
      const hasBody =
        Number(request.headers.get('content-length') ?? '0') > 0 || request.body !== null
      if (hasBody && type !== 'application/json') {
        return reject(415, 'invalid', 'walgit: an admin request with a body is application/json\n')
      }
    }
    // The canonical id only, as a token claim is: `foo.git` is `foo` to a git
    // client and would be `foo` here too, so a delete of "foo.git" would delete
    // "foo" and a create of "foo.git.git" would make a name nothing can address.
    if (name.endsWith('.git')) {
      return reject(
        400,
        'invalid',
        `walgit: ${JSON.stringify(name)} ends in .git; name the repository without it\n`,
      )
    }
    let resolved: ResolvedRepo
    try {
      resolved = resolveRepo(deps.reposDir, name)
    } catch {
      return reject(
        400,
        'invalid',
        `walgit: ${JSON.stringify(name)} is not a repository name walgit serves\n`,
      )
    }
    try {
      if (suffix === '/usage') {
        if (request.method !== 'GET') return NOT_FOUND()
        const row = await admin.usage(resolved.repoId)
        return row ? json(row) : NOT_FOUND()
      }
      if (suffix === '/revoke-tokens') {
        if (request.method !== 'POST') return NOT_FOUND()
        const declared = Number(request.headers.get('content-length') ?? '0')
        if (Number.isFinite(declared) && declared > MAX_REVOKE_BYTES) return revokeTooLarge()
        const text = await readBounded(request, MAX_REVOKE_BYTES)
        if (text === null) return revokeTooLarge()
        const parsed = parseRevoke(text)
        if (!parsed.ok) return reject(400, 'invalid', `walgit: ${parsed.message}\n`)
        const revoked = await admin.revokeTokens(resolved.repoId, parsed.since)
        if (revoked === 'later-than-now') {
          return reject(400, 'invalid', 'walgit: "since" must not be later than now\n')
        }
        return revoked ? json(revoked) : NOT_FOUND()
      }
      if (request.method === 'DELETE') {
        const result = await admin.delete(resolved)
        return json({
          repo: result.repoId,
          status: result.status,
          ...(result.collectAfter ? { collectAfter: result.collectAfter } : {}),
          deleted: result.deleted.length,
          retained: result.retained.length,
        })
      }
      if (request.method !== 'POST') return NOT_FOUND()

      // Bounded before it is read whole: a declared length over the cap is
      // refused unread, and a chunked body is cut off at the cap.
      const declared = Number(request.headers.get('content-length') ?? '0')
      if (Number.isFinite(declared) && declared > MAX_SEED_BYTES) return seedTooLarge()
      const text = await readBounded(request, MAX_SEED_BYTES)
      if (text === null) return seedTooLarge()
      const parsed = parseSeed(text)
      if (!parsed.ok) return reject(400, 'invalid', `walgit: ${parsed.message}\n`)

      const created = await admin.create(resolved, parsed.seed)
      if (created.kind === 'exists') {
        const when = created.collectAfter
          ? ` and is being deleted — the name is free once it is collected after ${created.collectAfter}`
          : ''
        return reject(
          409,
          'collision',
          `walgit: the repository "${created.repo}" already exists${when}\n`,
        )
      }
      if (created.kind === 'refused') {
        return reject(422, 'invalid', `walgit: ${created.message}\n`)
      }
      const { kind: _kind, ...body } = created
      return new Response(`${JSON.stringify(body)}\n`, {
        status: 201,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })
    } catch (err) {
      // The store, most often. Refused rather than thrown past the router, so
      // the answer carries the `served` stamp and a reason.
      return reject(503, 'unavailable', fault('the admin request could not be completed', err))
    }
  }

  /**
   * May this request's credential create, move or delete a protected branch
   * (docs/adr/0031)? A scoped token that says so (the gate above has already
   * held it to its own repository and to its mode), or the deployment
   * credential. Asked of the credential itself and not of "got past the gate",
   * which on a public deployment an anonymous request does.
   */
  function mayMoveProtected(request: Request, scoped: ScopedAccess): boolean {
    return scoped.kind === 'scoped'
      ? scoped.claims.move_protected === true
      : authorizedBy(request.headers.get('authorization'), deps.tokens)
  }

  /** One merge request, already authenticated. */
  async function merge(
    ops: MergeOps,
    request: Request,
    url: URL,
    claims: ScopedClaims | null,
    mayMove: boolean,
  ): Promise<Response> {
    let resolved: ResolvedRepo
    try {
      resolved = resolveRepo(deps.reposDir, url.searchParams.get('repo') ?? '')
    } catch {
      return mergeError(404, 'not-found', 'walgit: not found')
    }
    const declared = Number(request.headers.get('content-length') ?? '0')
    const tooLarge = () =>
      mergeError(413, 'invalid', `walgit: a merge request is at most ${MAX_MERGE_BODY_BYTES} bytes`)
    if (Number.isFinite(declared) && declared > MAX_MERGE_BODY_BYTES) return tooLarge()
    const text = await readBounded(request, MAX_MERGE_BODY_BYTES)
    if (text === null) return tooLarge()
    const parsed = parseMergeRequest(text)
    if (!parsed.ok) return mergeError(400, 'invalid', `walgit: ${parsed.message}`)

    // A merge is a push the host makes, so it is counted as one against the
    // per-source window (`src/rate-limit.ts`) — the tenant a scoped token
    // names, else the address. Unlike a client's push the verdict CAN be a
    // status here: this route is not git's, and nothing retries a 429 as a
    // transport fault. Charged before any work, so a refused merge costs the
    // container nothing; it uploads no bytes of its own.
    if (limiter) {
      const source = rateSourceOf(request, claims)
      if (source) {
        const verdict = limiter.admit({
          source,
          repoId: resolved.repoId,
          creating: false,
          bytes: 0,
        })
        if (!verdict.ok) return mergeError(429, 'rate-limited', verdict.message.trim())
      }
    }

    let result: MergeResult
    try {
      result = await ops.merge(resolved, parsed.request, {
        requestedBy: claims ? (claims.sub ?? `token for ${claims.repo}`) : 'admin credential',
        mayMoveProtected: mayMove,
      })
    } catch (err) {
      // The store or the Cache. Nothing moved: every way a merge moves a ref
      // is a push that succeeded, and a push that succeeded returns.
      return mergeError(503, 'unavailable', fault('the merge could not be completed', err).trim())
    }
    return mergeAnswer(result)
  }

  return async (request) => {
    const url = new URL(request.url)

    // Unauthenticated on purpose: an external health check carries no
    // credential, and this reveals nothing but that the container is up.
    if (url.pathname === HEALTH_PATH) return new Response('ok\n')

    // The sweeper's front door. Not part of the git protocol and not reachable
    // from the internet: the Worker deletes INTERNAL_HEADER from everything it
    // forwards, so a request carrying it can only have been originated by the
    // Worker's scheduled handler. A 404 rather than a 403 for the same reason
    // every other unroutable path gets one — an endpoint nobody may call should
    // not advertise that it exists.
    if (url.pathname === EXPIRE_PATH) {
      if (!deps.sweep || request.method !== 'POST') return NOT_FOUND()
      if (request.headers.get(INTERNAL_HEADER) !== '1') return NOT_FOUND()
      // `?collect=only` is the second daily sweep (`worker/index.ts`): finish
      // the deletions the first one started, tombstone nothing new.
      const report = await deps.sweep({ collectOnly: url.searchParams.get('collect') === 'only' })
      return new Response(`${JSON.stringify(report)}\n`, {
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })
    }

    // Current ref state, for the event stream's handshake. Internal for the
    // same reason expiry is: it is not part of the git protocol, and the Worker
    // strips INTERNAL_HEADER from everything arriving from the internet, so a
    // request carrying it can only have come from the Worker itself.
    if (url.pathname === REFS_PATH) {
      if (!deps.readRefs || request.method !== 'GET') return NOT_FOUND()
      if (request.headers.get(INTERNAL_HEADER) !== '1') return NOT_FOUND()
      const repoId = requestedRepoId(deps.reposDir, url)
      if (repoId === null) return NOT_FOUND()
      const refs = await deps.readRefs(repoId)
      return new Response(`${JSON.stringify({ repo: repoId, refs })}\n`, {
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })
    }

    // Read verdicts for the edge, which gates the event stream and cannot
    // verify a signature itself (docs/adr/0026). Above the deployment
    // credential gate because the caller presents the announce secret rather
    // than a read token, and a 404 rather than a 401 for everyone else, for
    // the same reason every other unroutable path gets one: an endpoint
    // nobody may call should not advertise that it exists.
    if (url.pathname === READ_VERDICT_PATH) {
      if (!priv?.announceSecret || request.method !== 'POST') return NOT_FOUND()
      if (!authorizedBy(request.headers.get('authorization'), [priv.announceSecret])) {
        return NOT_FOUND()
      }
      const body = (await request.json().catch(() => null)) as {
        credential?: unknown
        repos?: unknown
      } | null
      const repos = body?.repos
      const credential = body?.credential ?? null
      if (!Array.isArray(repos) || repos.some((repo) => typeof repo !== 'string')) {
        return new Response('walgit: expected { credential, repos: string[] }\n', { status: 400 })
      }
      if (credential !== null && typeof credential !== 'string') {
        return new Response('walgit: "credential" must be a string or null\n', { status: 400 })
      }
      // Verified ONCE for the whole list: one nonce stands for the window, so a
      // reader signs once and spends it on every repository it names, exactly
      // as it does across several clones.
      const presented = provedFingerprint(priv, credential)
      const verdicts: Record<string, boolean> = {}
      for (const repo of repos as string[]) {
        verdicts[repo] = await readVerdict(priv, deps.reposDir, repo, presented)
      }
      return new Response(`${JSON.stringify({ verdicts })}\n`, {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          // The Reader List it was read from can change with the next push, and
          // a cached "yes" is a revocation that does not take.
          'cache-control': 'no-store',
        },
      })
    }

    // The Read Challenge's nonce. Above the credential gate, like the
    // instructions below it and for the same reason: it is what a credential
    // for a Private repository is BUILT from, so a reader that had to
    // authenticate for it would have nowhere to start. It exists only where
    // there is a seed to derive one from — a deployment doing no read gating
    // should not answer as though it might.
    if (url.pathname === CHALLENGE_PATH) {
      if (!priv || request.method !== 'GET') return NOT_FOUND()
      const nonce = readChallengeNonce(priv.seed, priv.now?.() ?? Date.now())
      return new Response(`${JSON.stringify({ nonce })}\n`, {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          // The body is only true for ten minutes. A cache that outlived that
          // would hand every client a nonce the server has stopped accepting —
          // a challenge nobody can answer, from a response that looks fine.
          'cache-control': 'no-store',
        },
      })
    }

    // The instructions are the API surface, so they come BEFORE the credential
    // check: an agent that has to authenticate to learn how to authenticate
    // has nowhere to start. text/plain because the reader is a model with a
    // default fetch, not a browser — no markup to parse to find the endpoint.
    if (url.pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) {
      return new Response(
        renderInstructions(publicOrigin(request, url), deps.capabilities ?? ADVERTISES_NOTHING),
        { headers: { 'content-type': 'text/plain; charset=utf-8' } },
      )
    }

    // A scoped token (docs/adr/0021), judged by the same function the edge
    // judged it with. The edge has normally refused a bad one already; this is
    // the same rule held over whatever reaches the container another way.
    //
    // A valid one stands in for the deployment credential below, for its own
    // repository only — which is also what lets a `write` token create the
    // repository it names on first push, exactly as an admin token does. Every
    // gate after this one (the Read Challenge, Signer Lists, the rate limits)
    // still applies on top.
    const scoped = await scopedAccessOf(request.headers.get('authorization'), {
      keys: deps.scopedTokenKeys,
      known: [...deps.tokens, ...(priv?.announceSecret ? [priv.announceSecret] : [])],
      now: deps.tokenNow,
      maxLifetimeSeconds: deps.scopedTokenMaxLifetimeSeconds,
    })
    if (scoped.kind === 'invalid') {
      return reject(401, 'unauthorized', `walgit: ${scoped.reason}\n`, {
        'www-authenticate': BASIC_CHALLENGE,
      })
    }
    if (scoped.kind === 'misconfigured') {
      return reject(503, 'unavailable', `${scoped.reason}\n`)
    }
    // The admin routes (`src/admin.ts`). Here, below the scoped-token gate and
    // above the deployment one, because their credential is neither: a scoped
    // token has already been refused 403 above (the path is none of its
    // repository's surfaces), and the admin credential is demanded even on a
    // public deployment, whose gate below admits everyone. With no admin
    // credential configured the routes do not exist (a public instance has
    // nobody who could call them) and a 404 says exactly that. Nor do they
    // exist unless the deployment asked for them (`WALGIT_ADMIN`): the check
    // is here as well as where the ops are wired, as the merge route's is, so
    // a handler handed the ops by mistake still does not serve them.
    const adminRoute = ADMIN_REPOS_HTTP.exec(url.pathname)
    if (adminRoute && scoped.kind !== 'scoped') {
      const offered = (deps.capabilities ?? ADVERTISES_NOTHING).admin
      if (!offered || !deps.admin || deps.tokens.length === 0) return NOT_FOUND()
      if (!authorizedBy(request.headers.get('authorization'), deps.tokens)) return UNAUTHORIZED()
      return administer(deps.admin, request, adminRoute[1]!, adminRoute[2])
    }

    /** The admitted key this request came in with, if it came in with one. */
    let key: string | null = null
    if (scoped.kind === 'scoped') {
      const target = scopeTargetOf(request.method, url.pathname, url.search)
      // `per-message` is a promise that each named repository is judged, and
      // only the edge keeps it (the MCP tools, the event socket). Nothing here
      // does, so the container holds those paths as `elsewhere` — a route
      // added under them later is closed to a scoped token until it judges.
      const refused = scopeRefusal(
        scoped.claims,
        target.kind === 'per-message' ? { kind: 'elsewhere' } : target,
      )
      if (refused) return reject(refused.status, 'unauthorized', refused.message)
      // Revoked (`shared/token-revocation.ts`): the claimed repository's
      // Index says tokens issued before some instant are no longer good, read
      // on every request so a revocation holds from the next one. A read that
      // fails refuses rather than lets the token through.
      if (deps.tokensValidSince) {
        let since: string | null
        try {
          since = await deps.tokensValidSince(scoped.claims.repo)
        } catch (err) {
          return reject(503, 'unavailable', fault('token revocation could not be checked', err))
        }
        if (since !== null && tokenRevoked(scoped.claims.iat, since)) {
          return reject(401, 'unauthorized', revokedMessage(scoped.claims.repo, since), {
            'www-authenticate': BASIC_CHALLENGE,
          })
        }
      }
    } else if (!deps.public && !authorizedBy(request.headers.get('authorization'), deps.tokens)) {
      // No token. An admitted key is the other way in, and it reaches only
      // what `refuseKey` lets through. Everyone else gets the 401 that makes
      // git ask its credential helper.
      key = admittedKeyOf(request)
      if (key === null) return UNAUTHORIZED()
      const refused = await refuseKey(key, request, url)
      if (refused) return refused
    }

    // Push provenance, read back (docs/adr/0011). Placed HERE — below the
    // credential gate and above the git endpoints — because that position is
    // the requirement: the read is behind exactly the credential a clone of
    // this repository needs, so a public instance answers anyone and a
    // token-gated one answers nobody else, with no second authorization model
    // to keep in agreement with the first.
    if (url.pathname === PROVENANCE_PATH) {
      if (!deps.readProvenance || request.method !== 'GET') return NOT_FOUND()
      const repoId = requestedRepoId(deps.reposDir, url)
      if (repoId === null) return NOT_FOUND()
      // A repository nobody has signed a push to reads as an empty map, not a
      // 404 and not an error: signing is opt-in, so "no Signer recorded" is the
      // ordinary answer here and has to be a cheap one to consume.
      //
      // `claim` is OMITTED rather than null for an unclaimed one, so that the
      // absence a client tests for is the same absence the Index carries and
      // there is no second spelling of "nobody has claimed this name".
      // Read inside a try/catch for the same reason the git path has one: an
      // Index this instance cannot reach must refuse the read rather than
      // throw past the router, which would answer 500 with no `served` stamp
      // and be counted at the edge as walgit failing to refuse at all.
      let read: ProvenanceRead
      try {
        read = await deps.readProvenance(repoId)
      } catch (err) {
        // With no list to refuse with, a read that failed is said to have
        // failed rather than answered as a repository nobody signed.
        if (keyed && priv) {
          return reject(503, 'unavailable', fault('the repository could not be read', err))
        }
        read = { provenance: {}, claim: LOCKED }
      }
      const { provenance, claim } = read
      // Gated on the Claim this read already loaded. ADR-0011 put the
      // provenance read behind exactly the credential a clone needs, and a
      // Private repository's provenance is who pushed to a repository the
      // asker may not read.
      const refused = await refuseRead(request, url, claim)
      if (refused) return refused
      const body = { repo: repoId, provenance, ...(claim ? { claim } : {}) }
      return new Response(`${JSON.stringify(body)}\n`, {
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })
    }

    // One repository's refs and one level of its tree — what the two web pages
    // are rendered from (`shared/browse.ts`). Beside the provenance read and
    // gated identically: the deployment credential above, then the Read
    // Challenge below, because a browse is a read of the same repository a
    // clone reads and must not be a second authorization model.
    //
    // It exists only where the deployment offers the web view — `caps.web`, the
    // same field the list at the edge is claimed from — so with `WALGIT_WEB`
    // off this path is a 404, which is what "with the flag off it does not
    // exist" means.
    if (url.pathname === BROWSE_PATH) {
      const offered = (deps.capabilities ?? ADVERTISES_NOTHING).web
      if (!offered || !deps.browse || request.method !== 'GET') return NOT_FOUND()
      return browse(deps.browse, request, url, scoped.kind === 'scoped' ? scoped.claims : null)
    }

    // A merge the host performs (docs/adr/0022). Below the credential gate, so
    // it takes exactly the credential a push takes: a `write` scoped token for
    // this repository (a `read` one and another repository's were refused 403
    // above, by `scopeTargetOf` naming this path a write), or the deployment
    // credential. Every rule a push meets after that it meets too, because the
    // merge IS a push into the Cache (`src/merge.ts`).
    if (url.pathname === MERGE_PATH) {
      const offered = (deps.capabilities ?? ADVERTISES_NOTHING).merge
      if (!offered || !deps.merge) return NOT_FOUND()
      if (request.method !== 'POST') return NOT_FOUND()
      return merge(
        deps.merge,
        request,
        url,
        scoped.kind === 'scoped' ? scoped.claims : null,
        mayMoveProtected(request, scoped),
      )
    }

    // What Proposals a repository holds (docs/adr/0018). Beside the provenance
    // read and gated identically — the deployment credential above, then the
    // Read Challenge below — because it answers the same kind of question about
    // the same repository: on a Private name, who proposed what is part of what
    // the Reader List is protecting.
    //
    // It exists only where the deployment OFFERS Proposals. That is the derived
    // capability rather than the raw flag (`shared/capabilities.ts`): a Proposal
    // is a signed push to a name holding a Signer List, so on a deployment
    // without those the namespace is an ordinary one and there is no Proposal to
    // report. An instance that advertises none answers 404 here, which is what
    // "with the flag off it does not exist" means.
    const proposalRoute = PROPOSALS_HTTP.exec(url.pathname)
    if (proposalRoute) {
      const offered = (deps.capabilities ?? ADVERTISES_NOTHING).proposals
      if (!offered || !deps.readProposals || request.method !== 'GET') return NOT_FOUND()
      let repoId: string
      try {
        repoId = resolveRepo(deps.reposDir, proposalRoute[1]!).repoId
      } catch {
        // A bad name is a 404 rather than a challenge for a repository that
        // could not exist, exactly as it is on the git path below.
        return NOT_FOUND()
      }
      if (priv) {
        let claim: Claim | undefined
        try {
          claim = await priv.readClaim(repoId)
        } catch {
          claim = LOCKED
        }
        const refused = await refuseRead(request, url, claim)
        if (refused) return refused
      }
      let proposals: ProposalListing[]
      try {
        proposals = await deps.readProposals(repoId)
      } catch (err) {
        // Refused rather than answered empty. Every other absence here is an
        // ordinary answer, but "this repository has no Proposals" read out of an
        // Index we could not reach is a wrong answer a client cannot tell from a
        // right one — and one an agent would act on by pushing a duplicate.
        return reject(503, 'unavailable', fault('the repository could not be read', err))
      }
      return new Response(`${JSON.stringify({ repo: repoId, proposals })}\n`, {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          // Every field in it is derived from where refs point right now, and
          // `merged` flips the moment somebody pushes the target. A cached copy
          // is a Proposal reported open after it was accepted.
          'cache-control': 'no-store',
        },
      })
    }

    const route = SMART_HTTP.exec(url.pathname)
    if (!route) return NOT_FOUND()

    // A read of a Private repository, refused before anything is created or
    // synced — `git-receive-pack` is deliberately not one of these: what a
    // push may do is the Signer List's question (docs/adr/0012), asked in the
    // hooks, and asking it twice in two places is how the two answers drift.
    //
    // `info/refs` IS one, including the `?service=git-receive-pack`
    // advertisement a push begins with. That advertisement hands over every ref
    // name and oid in the repository, which is a read whatever the client
    // intends to do next, and leaving it open would publish the shape of every
    // Private repository to anyone who appended a query parameter. The cost is
    // that pushing to a Private repository needs the same credential reading it
    // does — the same key the pusher already signs with, and the helper the 401
    // names.
    if (priv && route[2] !== 'git-receive-pack') {
      let claim: Claim | undefined
      let repoId: string
      try {
        repoId = resolveRepo(deps.reposDir, route[1]!).repoId
      } catch {
        // A bad name is a 404 here exactly as it is below, rather than a
        // challenge for a repository that could not exist.
        return NOT_FOUND()
      }
      try {
        claim = await priv.readClaim(repoId)
      } catch {
        // A repository whose Reader List cannot be read must not be served on
        // the assumption that it has none: the failure direction here is
        // handing out a Private repository, which is unrecoverable. Refused
        // with the challenge, as an unproven reader is.
        claim = LOCKED
      }
      const refused = await refuseRead(request, url, claim)
      if (refused) return refused
    }

    // A READ of a repository with no refs, answered here and creating nothing
    // (`src/empty-read.ts` says what the answers are and why git needs them).
    //
    // Placed above `ensureRepo` because that is the whole point twice over: a
    // read must not bring a name into existence — pushing is what does that —
    // and the `git-upload-pack` round that push negotiation dies on arrives
    // AFTER the `git-receive-pack` advertisement has already created the
    // repository, so "does it exist" is the wrong question and "does it hold a
    // ref" is the right one.
    //
    // The ref state comes from the INDEX, not this node's disk, for the reason
    // everything else here reads the Index: the disk is a cache, and a cold
    // node's empty directory is not evidence that a repository is empty. That
    // costs one extra Index read on a read of a repository that turns out to
    // have refs; on one that does not, it replaces the `syncRepo` this branch
    // skips. An Index this instance cannot reach hands the request back to the
    // ordinary path rather than inventing "no refs" out of a failure, which
    // would answer a real repository as though it were free.
    // The `git-receive-pack` half of the protocol is excluded from the Index
    // read as well as from the answers: a push must still create the name it
    // names, and asking the store about it would be a round trip spent to
    // reach the same `ensureRepo` below.
    const reads =
      route[2] === 'git-upload-pack' ||
      (route[2] === 'info/refs' && url.searchParams.get('service') === 'git-upload-pack')
    if (deps.readRefs && reads) {
      let refless = false
      try {
        const repoId = resolveRepo(deps.reposDir, route[1]!).repoId
        refless = Object.keys(await deps.readRefs(repoId)).length === 0
      } catch {
        refless = false
      }
      if (refless) {
        const answer = await emptyReadResponse(request, url, route[2]!)
        if (answer) return answer
      }
    }

    // What this source has spent in the window, and whether this push fits in
    // what is left (`src/rate-limit.ts`).
    //
    // Only the POST, because only the POST is a push: the advertisement that
    // precedes it hands over nothing and charging it would make every push cost
    // two. Only here, because this is the one layer that sees both the source
    // the edge attributed the request to and the repository it names.
    //
    // The verdict does not become a status code. git reports a 4xx on this
    // route as `RPC failed; HTTP …`, which reads as a transport fault and gets
    // retried — the exact failure the size caps were written to stop being. So
    // the refusal rides down to `pre-receive`, which speaks it as a reject line
    // before a single object is stored.
    let refusal: string | undefined
    if (limiter && route[2] === 'git-receive-pack' && request.method === 'POST') {
      // The tenant a VERIFIED scoped token names, when it names one — `scoped`
      // is only `scoped` once the signature, expiry and grant have all passed
      // above — and otherwise the address, exactly as before.
      const source = rateSourceOf(request, scoped.kind === 'scoped' ? scoped.claims : null)
      // Unattributable: a request that reached the container without passing
      // the edge, or a local deployment. Pooling everything walgit cannot name
      // into one bucket would let the first such request throttle every other.
      if (source) {
        let repoId: string | null = null
        try {
          repoId = resolveRepo(deps.reposDir, route[1]!).repoId
        } catch {
          // A name walgit would not serve is a 404 below; nothing is charged
          // for a push that is about to be refused for a different reason.
          repoId = null
        }
        if (repoId !== null) {
          const verdict = limiter.admit({
            source,
            repoId,
            creating: await creatingName(repoId),
            bytes: declaredBytes(request),
          })
          if (!verdict.ok) refusal = verdict.message
        }
      }
    }

    let repo
    try {
      repo = deps.ensureRepo(resolveRepo(deps.reposDir, route[1]!))
    } catch {
      // A bad repo name is indistinguishable from a missing one, deliberately.
      return NOT_FOUND()
    }

    if (deps.syncRepo) {
      try {
        await deps.syncRepo(repo)
      } catch (err) {
        // Serving a repo we could not verify against the log would hand out
        // refs that may already have been superseded, which for a fetch is
        // indistinguishable from data loss. Refuse instead.
        return reject(503, 'unavailable', fault('the repository could not be read', err))
      }
    }

    // What `pre-receive` is told about this request: the refusal above, whether
    // its credential may move protected branches, and, where the server admits
    // keys, who was let in (docs/adr/0032).
    const letIn: LetIn | null = !keyed
      ? null
      : key !== null
        ? { kind: 'key', fingerprint: key }
        : { kind: scoped.kind === 'scoped' ? 'token' : 'admin' }
    const env = {
      ...(letIn ? { [PUSHER_ENV]: letInValue(letIn) } : {}),
      ...(refusal ? { [REFUSE_ENV]: refusal } : {}),
      ...(mayMoveProtected(request, scoped) ? { [MOVE_PROTECTED_ENV]: '1' } : {}),
    }
    return deps.runBackend({
      repo,
      pathInfo: url.pathname,
      request,
      ...(Object.keys(env).length > 0 ? { env } : {}),
    })
  }
}

/**
 * The kind the edge counts a merge refusal by, as `reject` names one: a lost
 * race or a conflict is a `collision`, and the rest name themselves.
 */
function mergeRejectKind(status: number): ContainerRejectKind {
  if (status === 409) return 'collision'
  if (status === 429) return 'size-cap'
  if (status === 503) return 'unavailable'
  if (status === 404) return 'not-found'
  if (status === 403) return 'unauthorized'
  return 'invalid'
}

/**
 * A merge's result as HTTP. Every refusal is JSON with an `error` that says
 * which one it is, because a client choosing between "read the target again"
 * (`stale`, `contended`), "resolve it in a clone" (`conflict`) and "this will
 * never work here" (`signed`) must not have to parse a sentence to know which.
 */
function mergeJson(status: number, body: Record<string, unknown>): Response {
  return new Response(`${JSON.stringify(body)}\n`, {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...(status >= 400 ? { [REJECT_HEADER]: mergeRejectKind(status) } : {}),
    },
  })
}

/** A merge refusal that is not one of `MergeResult`'s: the request, the window, the store. */
function mergeError(status: number, error: string, message: string): Response {
  return mergeJson(status, { error, message })
}

function mergeAnswer(result: MergeResult): Response {
  switch (result.kind) {
    case 'merged': {
      const { kind: _kind, summary, ...rest } = result
      return mergeJson(200, {
        ...rest,
        ...(summary ?? { files: null, totals: null, truncated: true }),
      })
    }
    case 'not-found':
      return mergeJson(404, { error: 'not-found', message: `walgit: ${result.message}` })
    case 'invalid':
      return mergeJson(400, { error: 'invalid', message: `walgit: ${result.message}` })
    case 'unrelated':
      return mergeJson(400, {
        error: 'unrelated',
        message: 'walgit: the source and the target share no history, so there is nothing to merge',
      })
    case 'stale':
      return mergeJson(409, {
        error: 'stale',
        ref: result.ref,
        expected: result.expected,
        actual: result.actual,
        message: `walgit: ${result.ref} is at ${result.actual}, not ${result.expected} — read it again and decide whether to merge onto it`,
      })
    case 'contended':
      return mergeJson(409, {
        error: 'contended',
        ref: result.ref,
        message: `walgit: ${result.message}`,
      })
    case 'not-fast-forward':
      return mergeJson(409, {
        error: 'not-fast-forward',
        ref: result.ref,
        message: `walgit: ${result.ref} is not an ancestor of the source, so this is not a fast-forward — squash it, or merge in a clone`,
      })
    case 'up-to-date':
      return mergeJson(409, {
        error: 'up-to-date',
        ref: result.ref,
        message: `walgit: ${result.ref} already holds everything the source would bring`,
      })
    case 'conflict':
      return mergeJson(409, {
        error: 'conflict',
        conflicts: result.paths,
        message: `walgit: the squash conflicts in ${result.paths.length} path${result.paths.length === 1 ? '' : 's'} — resolve it in a clone and push`,
      })
    case 'signed':
      return mergeJson(403, { error: 'signed', message: `walgit: ${result.message}` })
    case 'protected':
      return mergeJson(403, { error: 'protected', message: result.message })
    case 'refused':
      return mergeJson(422, { error: 'refused', message: result.message })
    case 'too-large':
      return mergeJson(503, {
        error: 'too-large',
        message:
          'walgit: this merge is too large to build on the request path — merge it in a clone and push',
      })
    case 'unavailable':
      return mergeJson(503, { error: 'unavailable', message: `walgit: ${result.message}` })
  }
}

/**
 * Who a push is counted against (`src/rate-limit.ts`): the tenant, when a
 * verified scoped token carries `sub`, else the address `sourceOf` attributes.
 * A tenant is counted even when no address is visible — the token, not the
 * network, is what names it.
 */
function rateSourceOf(request: Request, claims: ScopedClaims | null): RateSource | null {
  if (claims?.sub !== undefined && claims.sub !== '') return { per: 'tenant', sub: claims.sub }
  const address = sourceOf(request)
  return address === null ? null : { per: 'address', address }
}

/**
 * The client this request is attributed to, or `null` when walgit cannot
 * attribute it.
 *
 * `cf-connecting-ip` first: the container is reachable only through the Worker,
 * and Cloudflare sets that header at the edge over whatever the client sent, so
 * it is the one address here a client cannot choose for itself.
 * `x-forwarded-for` is the fallback for a deployment fronted by something else,
 * and its FIRST entry is the client — the rest are proxies.
 */
function sourceOf(request: Request): string | null {
  const direct = request.headers.get('cf-connecting-ip')?.trim()
  if (direct) return direct
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  return forwarded ? forwarded : null
}

/**
 * What this push says it weighs.
 *
 * `content-length`, and a chunked push declares none — which reads as 0 and is
 * charged as 0, deliberately. The exact size of a chunked push is known only
 * once it has been uploaded, and by then the bytes have already been spent;
 * the cap that bounds THAT is the per-push size cap, refused in `pre-receive`
 * on the quarantine pack (`src/limits.ts`). This one bounds the volume a source
 * declares, and a client under-declaring it is refused by the other.
 */
function declaredBytes(request: Request): number {
  const declared = Number(request.headers.get('content-length') ?? '0')
  return Number.isFinite(declared) && declared > 0 ? declared : 0
}

/** A revoke body is `{"since": "<ISO instant>"}` at most. */
const MAX_REVOKE_BYTES = 1024

const revokeTooLarge = () =>
  reject(413, 'size-cap', `walgit: a revoke body is at most ${MAX_REVOKE_BYTES} bytes\n`)

const seedTooLarge = () =>
  reject(413, 'size-cap', `walgit: a seed body is at most ${MAX_SEED_BYTES} bytes\n`)

/** A request body as text, or `null` once it passes `limit` bytes. */
async function readBounded(request: Request, limit: number): Promise<string | null> {
  if (!request.body) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      // Stop the upload rather than leave the rest of it in flight.
      await reader.cancel().catch(() => {})
      return null
    }
    chunks.push(value)
  }
  const joined = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    joined.set(chunk, at)
    at += chunk.byteLength
  }
  return new TextDecoder().decode(joined)
}

/**
 * The fingerprint this request PROVED, or `null`.
 *
 * The reader presents `Basic base64(<fingerprint>:<signature>)`, read by
 * `presentedSignature` — and the username half is deliberately not what is
 * trusted: a fingerprint is public, so the answer comes from the verifier,
 * which reports the key it actually verified the signature against.
 *
 * Both accepted nonces are tried, newest first, because a reader that fetched
 * its challenge just before a window boundary signed the older one and must not
 * be refused for the network's timing.
 */
function provedFingerprint(priv: PrivateReads, authorization: string | null): string | null {
  const signature = presentedSignature(authorization ?? '')
  if (!signature) return null
  for (const nonce of acceptedNonces(priv.seed, priv.now?.() ?? Date.now())) {
    const fingerprint = priv.verifyRead(nonce, signature)
    if (fingerprint) return fingerprint
  }
  return null
}

/**
 * May this proved key read this repository? The verdict route's per-repository
 * answer, and `readAllowed` again rather than a second rule.
 *
 * Fails closed twice over: a name walgit would not serve is refused rather
 * than resolved into one it would, and an Index this instance cannot reach is
 * read as `LOCKED` — the same substitution the clone path makes, for the same
 * reason. Handing out a Private repository is the unrecoverable direction.
 */
async function readVerdict(
  priv: PrivateReads,
  reposDir: string,
  repo: string,
  presented: string | null,
): Promise<boolean> {
  let repoId: string
  try {
    repoId = resolveRepo(reposDir, repo).repoId
  } catch {
    return false
  }
  let claim: Claim | undefined
  try {
    claim = await priv.readClaim(repoId)
  } catch {
    claim = LOCKED
  }
  return readAllowed({ enabled: true, claim, presented })
}

/**
 * The repository a `?repo=` reader names, or `null` when it names none walgit
 * would serve.
 *
 * Through `resolveRepo`, which is the same gate a path segment goes through —
 * a name accepted here and refused there would be a repository half the service
 * can see, which is exactly what `REPO_ID` exists to stop.
 */
function requestedRepoId(reposDir: string, url: URL): string | null {
  try {
    return resolveRepo(reposDir, url.searchParams.get('repo') ?? '').repoId
  } catch {
    return null
  }
}

/**
 * The host in the example has to be the host the agent typed. Behind a proxy
 * (the deployment is fronted by a Worker) the request URL carries the internal
 * address, so the forwarded headers win when present.
 */
function publicOrigin(request: Request, url: URL): string {
  const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host')
  if (!host) return url.origin
  const proto = request.headers.get('x-forwarded-proto') ?? url.protocol.replace(':', '')
  return `${proto}://${host}`
}
