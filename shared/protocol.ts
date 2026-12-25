/**
 * The wire contract walgit's two halves speak.
 *
 * walgit is one service in two processes: a container running git behind
 * `src/`, and a Cloudflare Worker in front of it (`worker/`). They cannot share
 * a bundle — `@types/bun` and `@cloudflare/workers-types` are contradictory
 * ambient declarations, so each half gets its own tsconfig — but every fact in
 * this file is a fact BOTH halves have to agree on exactly: a header one sets
 * and the other reads, a path one strips and the other trusts, a grammar one
 * validates a name against and the other validates the same name against on a
 * different transport.
 *
 * Those facts used to be written twice, once on each side, with a comment
 * explaining that the copy was deliberate. Two of them had already drifted by
 * the time anyone looked (docs/adr/0010). What is actually true is narrower
 * than "the halves cannot share code": a module that imports NO runtime is
 * valid under both type systems, and `shared/` is exactly that category —
 * compiled by `tsconfig.json` and `tsconfig.worker.json` both, so "this is
 * runtime-neutral" is something the build fails on rather than a comment.
 *
 * The rule for this directory is one sentence: **`shared/` imports no runtime,
 * and both halves may import it.**
 */

// ── Headers ─────────────────────────────────────────────────────────────────

/**
 * Headers that make a response countable in front of the container.
 *
 * The Worker counts refusals BY KIND, and it cannot derive the kind from a
 * status code several refusals share. So whichever layer refuses names the kind
 * here, and every response the container produces carries the `served` stamp —
 * its absence is precisely what lets the Worker see that something in FRONT of
 * walgit refused a request walgit should have refused itself.
 */
export const SERVED_HEADER = 'x-walgit-served'
export const REJECT_HEADER = 'x-walgit-reject'

/** Header the container sets on the first response after it started. */
export const COLD_HEADER = 'x-walgit-cold'

/**
 * The header that marks a REQUEST as coming from the Worker's own handlers
 * rather than from the internet.
 *
 * Expiry DELETES repositories and the container is world-reachable by design,
 * so the endpoints that run it must not be. The Worker strips this header from
 * every request it proxies from a client and sets it only on the ones it
 * originates itself, which makes "the Worker asked" unforgeable from outside
 * without inventing a second credential for a service whose whole point is not
 * having one.
 */
export const INTERNAL_HEADER = 'x-walgit-internal'

/**
 * The environment variable a per-request refusal travels down in — from the
 * smart-HTTP handler, through `git http-backend`, to `pre-receive`, which
 * prints it and exits non-zero (`src/rate-limit.ts`).
 *
 * A contract between three files, so it is named once here beside the headers
 * rather than spelled out in each of them. It is per-REQUEST and never part of
 * the container's own environment: it is set by the handler that judged this
 * push, and `src/git-backend.ts` refuses to carry a process-level one, which
 * would refuse every push on the instance with a message written for one
 * client. It reaches the hook as a variable rather than a header because a hook
 * is a process git spawns three levels down, where a request does not reach.
 */
export const REFUSE_ENV = 'WALGIT_REFUSE'

/**
 * `1` when the request's credential may move protected branches
 * (docs/adr/0031), carried to `pre-receive` the way `REFUSE_ENV` is: decided per
 * request by whoever verified the credential, and never taken from the
 * process's own environment. Absent means it may not.
 */
export const MOVE_PROTECTED_ENV = 'WALGIT_MOVE_PROTECTED'

/**
 * Who the front door let in, on a server that admits keys (docs/adr/0032):
 * `admin`, `token`, or the key's fingerprint. Carried to the push hooks as
 * `MOVE_PROTECTED_ENV` is, per request and never from the process.
 */
export const PUSHER_ENV = 'WALGIT_PUSHER'

/** Stripped before the response leaves the Worker — internal, not protocol. */
export const INTERNAL_HEADERS = [SERVED_HEADER, REJECT_HEADER, COLD_HEADER] as const

// ── Paths ───────────────────────────────────────────────────────────────────

/** Liveness. Unauthenticated: it reveals nothing but that the container is up. */
export const HEALTH_PATH = '/_walgit/health'

/** The sweeper's front door. `INTERNAL_HEADER` only — see above. */
export const EXPIRE_PATH = '/_walgit/expire'

/**
 * The sweeper's two Cron Triggers, which `wrangler.jsonc` must list verbatim —
 * the Worker tells them apart by the expression it was fired with.
 *
 * The first is a full sweep: it tombstones what has gone idle and collects
 * what is past its grace. The second runs a grace period later and only
 * collects, so a repository tombstoned at 04:00 is gone by 05:15 rather than
 * waiting a day for the next full sweep — 75 minutes covers the default
 * one-hour `WALGIT_DELETE_GRACE_MS` and the time the first sweep itself takes.
 * A longer grace is safe, just slower: whatever the second sweep finds still
 * inside it is collected by the next day's first.
 */
export const SWEEP_CRON = '0 4 * * *'
export const COLLECT_CRON = '15 5 * * *'

/** One repository's ref state, for the event stream's handshake. Internal. */
export const REFS_PATH = '/_walgit/refs'

/**
 * One repository's push provenance: ref → the Signer that moved it, and when
 * (docs/adr/0011).
 *
 * Unlike `REFS_PATH` beside it, this one is for CLIENTS — an agent asking the
 * host who pushed — so it is gated by the ordinary read credential rather than
 * by `INTERNAL_HEADER`. Deliberately not on the ref-event stream: ADR-0009
 * froze that wire to "a ref moved, and to what", and provenance is separate
 * state with a different lifetime and a different reader.
 *
 * The repository is a query parameter rather than a path segment because
 * `SMART_HTTP` is the three git endpoints and no more; widening that grammar
 * to carry a fourth would change what the Worker counts as a clone.
 */
export const PROVENANCE_PATH = '/_walgit/provenance'

/**
 * The Read Challenge's nonce (docs/adr/0026).
 *
 * Unauthenticated on purpose, and the one endpoint that has to be: it is what a
 * credential for a Private repository is built FROM, so a reader that had to
 * authenticate to fetch it would have nowhere to start. It reveals nothing — an
 * HMAC of a seed and the clock, the same value for every repository on the host
 * and for everyone who asks.
 *
 * Fetched by the client rather than taken from the 401's `WWW-Authenticate`,
 * because only git ≥ 2.42 forwards `wwwauth[]` to a credential helper and a
 * version cut-off an agent cannot see is a footgun. The header is still sent,
 * because that is what the header is for.
 */
export const CHALLENGE_PATH = '/_walgit/challenge'

/**
 * Whether one presented credential may read each of several repositories
 * (docs/adr/0026).
 *
 * The Worker gates the event stream and cannot spawn `ssh-keygen`, so it asks
 * the half that can: it POSTs `{ credential, repos }` and is answered
 * `{ verdicts: { <repo>: boolean } }`. A second verifier at the edge — an SSH
 * signature parser over WebCrypto — would have to agree with `ssh-keygen`
 * forever, which is the second authorization model ADR-0026 refuses.
 *
 * Authenticated like Announce rather than by `INTERNAL_HEADER`: it is the
 * mirror of that call, the same secret proves the same "this is walgit's own
 * edge", and a route that hands out read verdicts should carry a credential of
 * its own rather than a header's absence.
 */
export const READ_VERDICT_PATH = '/_walgit/read-verdict'

/**
 * The signature namespace a reader proves a key in.
 *
 * `walgit-read`, never `git`. `ssh-keygen` binds the namespace into the signed
 * bytes, so a Read Challenge signature cannot be replayed as a Push
 * Certificate (`PUSH_CERT_NAMESPACE`) nor as an SSH authentication — which is
 * the property ADR-0011 leaned on in the other direction.
 */
export const READ_CHALLENGE_NAMESPACE = 'walgit-read'

/** The `WWW-Authenticate` scheme a Private repository challenges in. */
export const READ_CHALLENGE_SCHEME = 'walgit-ssh'

/** Where a subscriber connects. A WebSocket upgrade, and nothing else. */
export const EVENTS_PATH = '/_walgit/events'

/**
 * The Model Context Protocol endpoint (Streamable HTTP), answered at the edge.
 *
 * An MCP client reaches walgit by URL, so there is nothing to install and
 * nothing to spawn — which is the whole reason it is here rather than in a
 * package an agent's harness has to start. It carries only what the host can
 * answer without the agent's disk: a name's state, a ref moving, who pushed it,
 * and the manual. Everything that touches a clone stays a shell command.
 *
 * Under `/_walgit/` like health, events and provenance, and for the same
 * reason: the prefix is reserved, and a repository is reached at
 * `/<name>.git/…`, so this route cannot shadow one — not even a repository
 * actually called `mcp`, which lives at `/mcp.git/…`.
 *
 * Both verbs, on one path: Streamable HTTP puts client messages on POST and the
 * server-to-client stream on GET, and a transport that claimed only one of them
 * is a client that connects and then hears nothing.
 */
export const MCP_PATH = '/_walgit/mcp'

/**
 * Where the container publishes a push it has already made durable.
 *
 * The container reaches the Worker over the public internet, so unlike the
 * expiry sweep this cannot ride on a stripped header — it carries a shared
 * secret instead (`WALGIT_EVENTS_TOKEN`).
 */
export const ANNOUNCE_PATH = '/_walgit/announce'

/**
 * The admin routes: one repository created (optionally seeded), deleted, or
 * measured, by a server holding the admin credential and no store credentials
 * (`src/admin.ts`).
 *
 *   POST   /_walgit/admin/repos/<name>         create; an optional JSON seed
 *   DELETE /_walgit/admin/repos/<name>         delete, with the delete grace
 *   GET    /_walgit/admin/repos/<name>/usage   what the log holds for it
 *   POST   /_walgit/admin/repos/<name>/revoke-tokens
 *                                              revoke its scoped tokens issued
 *                                              before now (or a given time)
 *
 * Group 1 is the repository, group 2 is `/usage`, `/revoke-tokens` or absent. Under the reserved
 * prefix, so no repository name can reach it: a repository id begins with a
 * letter or a digit (`REPO_ID`), never `_`, and a repository is cloned at
 * `/<name>.git/…` anyway. A scoped token is never accepted here — the path is
 * none of the repository surfaces `scopeTargetOf` names, so it is judged
 * `elsewhere` and refused 403 at the edge and again in the container.
 */
export const ADMIN_REPOS_HTTP = /^\/_walgit\/admin\/repos\/([^/]+)(\/usage|\/revoke-tokens)?$/

/**
 * The repository list — the web view's one page that is about the deployment
 * rather than about a name (`shared/repo-list.ts`).
 *
 * Not under `/_walgit/`, unlike every path above it: this one is TYPED by a
 * person into a browser, and the reserved prefix exists for endpoints a client
 * speaks rather than for pages someone reads. It lives here rather than in
 * `shared/repo-list.ts` so `classifyRequest` can name the route without
 * importing the renderer.
 *
 * Same collision argument as `/llms.txt` and its neighbours: a repository is
 * reached at `/<name>.git/…`, so a repository actually called `repos` keeps its
 * clone URL and only loses its bare browse URL (README).
 */
export const REPOS_PATH = '/repos'

/**
 * One repository's refs and one level of its tree, read on the Cache.
 *
 * `?repo=&op=refs|tree|blob|raw|log&ref=&path=`; `?repo=&op=compare&base=&head=`,
 * a review of a branch with no checkout (README, *Comparing two refs*); and
 * `?repo=&op=archive&ref=`, one commit as a tarball (README, *Downloading a
 * commit as a tarball*). The last two are the ops a client calls directly
 * rather than through a page. Under `/_walgit/` for the reason every endpoint
 * above is: the prefix is reserved and a repository is reached at
 * `/<name>.git/…`, so it cannot shadow one.
 *
 * Every other op is for the EDGE rather than for a client — the browse pages are
 * rendered from its answer (`shared/browse.ts`) — but it is gated as the
 * Provenance Read beside it is, by the deployment credential and then the Read
 * Challenge, rather than by `INTERNAL_HEADER`: it answers a question about one
 * repository, and the credential a clone of that repository needs is exactly
 * the credential a browse of it needs.
 *
 * Unlike every other read here it has to touch the Cache, because the Index
 * holds refs and no objects — which is why it is the container that answers it
 * at all, where the repository list is answered at the edge off the log.
 */
export const BROWSE_PATH = '/_walgit/browse'

/**
 * A merge the host performs (docs/adr/0022): `POST ?repo=<name>` with a JSON
 * body naming the source, the target, the method and the commit the target is
 * expected to be at (`src/merge.ts`).
 *
 * Its own path rather than an op of `BROWSE_PATH`, because it is a WRITE: a
 * browse is a read a `read` token may make and the web view's flag governs,
 * and a merge is neither. The name rides the query string as the compare's
 * does, so the scope check reads it the same way. It exists only where the
 * deployment sets `WALGIT_MERGE`; everywhere else it is the 404 any path walgit
 * does not serve is.
 */
export const MERGE_PATH = '/_walgit/merge'

/**
 * The browse URLs a person types: `/<name>`, and `/<name>/<kind>/<rest>` for
 * each of the four GitHub-shaped reads.
 *
 * Group 1 is the repository; group 2 is the kind; group 3 is everything after
 * it, which is a ref and a path RUN TOGETHER — a branch name may contain
 * slashes, so where one ends is a question only the Index can answer
 * (`shared/browse.ts` splits it by longest ref prefix). The regex therefore
 * takes the remainder whole rather than pretending the URL says where the
 * boundary is.
 *
 * The kinds are spelled out rather than matched as `[^/]+` so a URL naming one
 * walgit does not serve — `/<name>/blame/…` — is not a page at all rather than
 * a browse that 404s from deeper in; and so a repository page cannot be
 * confused with a directory inside one.
 *
 * Not under `/_walgit/`, like `REPOS_PATH` and for the same reason: these are
 * pages someone reads rather than endpoints a client speaks. Same collision
 * argument too — a repository is cloned at `/<name>.git/…`, so a repository
 * called `repos` keeps its clone URL and only loses its bare browse URL.
 */
export const BROWSE_HTTP = /^\/([^/]+)(?:\/(tree|blob|raw|commits)\/(.+))?$/

/**
 * Which of the four reads a browse URL names.
 *
 * `tree` is a directory (and the bare `/<name>`), `blob` a file's page, `raw`
 * its bytes, `commits` the history. One vocabulary for the URL, the container's
 * `op` and the page renderer, so a route the edge claims and the container does
 * not answer is a type error rather than a 404 someone finds later.
 */
export type BrowseKind = 'tree' | 'blob' | 'raw' | 'commits'

/** A browse URL, as the page routes spell one. */
export interface BrowseRoute {
  repo: string
  kind: BrowseKind
  /** Everything after the kind: a ref and a path run together, or `''`. */
  rest: string
}

/**
 * Is this one of the two browse pages, and which repository?
 *
 * Only GET and HEAD, and only a name walgit would actually serve — the path is
 * attacker-controlled, and a name this accepted and `resolveRepo` refused would
 * be a page about a repository half the service can see.
 *
 * Here beside the grammar rather than in `shared/browse.ts` for the reason
 * `SMART_HTTP` is here: the edge ROUTES on it and `classifyRequest` COUNTS on
 * it, and two readings of the grammar would be a metric describing traffic
 * that never happened. The classifier makes one deliberate narrowing on top of
 * it — a path whose SHAPE already has a bucket (`/wp-login.php`, `/.env`) keeps
 * that bucket rather than becoming a repository page, so the scanner baseline
 * those buckets exist to measure stays measurable. It is stated there, once.
 */
export function wantsBrowse(method: string, pathname: string): BrowseRoute | null {
  if (method !== 'GET' && method !== 'HEAD') return null
  const route = BROWSE_HTTP.exec(pathname)
  if (!route) return null
  const repo = route[1]!
  if (!REPO_ID.test(repo)) return null
  // A bare `/<name>` is the tree at the default branch: the kind is absent
  // from the URL because there is nothing yet to disambiguate.
  return { repo, kind: (route[2] as BrowseKind | undefined) ?? 'tree', rest: route[3] ?? '' }
}

/**
 * The challenge every walgit refusal of a read carries.
 *
 * One string, because it is answered by two very different clients and refused
 * in four places: git prompts for a credential only when challenged in this
 * scheme (which is what makes `git clone https://…` work interactively at all),
 * and a browser prompts for the same reason on the web view. The realm is what
 * ties them together — one credential answers both — so it is stated here with
 * the rest of the wire vocabulary rather than typed out at each refusal.
 */
export const BASIC_CHALLENGE = 'Basic realm="walgit"'

// ── Grammar ─────────────────────────────────────────────────────────────────

/**
 * The smart-HTTP protocol is three endpoints and no more.
 *
 * Everything else a bare repo exposes over HTTP is DUMB http — raw objects,
 * packs, HEAD — which would read the on-disk cache directly and bypass the WAL
 * the cache is derived from. Not routed, so not served.
 *
 * Group 1 is the repository; group 2 is the endpoint. The container routes on
 * the first and the Worker classifies on both, which is why there is one regex
 * and not one per reader: a path the Worker counts as a clone and the container
 * declines to route would be a metric describing traffic that never happened.
 */
export const SMART_HTTP = /^\/([^/]+)\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/

/**
 * The Proposal read surface: `GET /<name>.git/proposals` (docs/adr/0018).
 *
 * Group 1 is the repository. Beside `SMART_HTTP` rather than inside it,
 * deliberately: that regex is the git protocol and the Worker CLASSIFIES on it,
 * so a fourth endpoint added there would change what the edge counts as a
 * clone. This is a walgit endpoint that happens to live under the repository's
 * own name, which is what ADR-0018 named it and what makes it discoverable from
 * the URL an agent already has.
 */
export const PROPOSALS_HTTP = /^\/([^/]+)\.git\/proposals$/

/**
 * Would the container route this path at all?
 *
 * Everything the container answers lives under one of four shapes: `/`, the
 * reserved `/_walgit/` prefix, the three smart-HTTP endpoints, and the Proposal
 * read. Any other path is a 404 there, and on a public deployment the edge says
 * so itself rather than waking the one container to hear it — a scanner asking
 * for `/.env` every few minutes is otherwise enough to keep it from ever
 * sleeping. A route added to `src/http.ts` outside these shapes must be added
 * here too; `src/edge-answers.test.ts` holds the two lists against each other.
 */
export function containerRoutes(pathname: string): boolean {
  return (
    pathname === '/' ||
    pathname.startsWith('/_walgit/') ||
    SMART_HTTP.test(pathname) ||
    PROPOSALS_HTTP.test(pathname)
  )
}

/**
 * A repo id is one flat segment.
 *
 * Flat because the WAL keys repositories by id (docs/adr/0007), not by a
 * directory tree, and a hierarchy on disk that the log cannot express would
 * drift the moment a repo is rebuilt from the log. The same gate applies to a
 * name arriving in a URL path (`src/repo.ts`) and to one arriving over the
 * event socket (`shared/events.ts`) — both are attacker-controlled, and a name
 * one accepts and the other rejects is a repository half the service can see.
 */
export const REPO_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** A ref name, as git writes it. Full name only: `main` is not a ref. */
export const REF_NAME = /^refs\/[A-Za-z0-9._\-/]+$/

/**
 * A Proposal id: the LAST segment of `refs/walgit/proposals/<target>/<id>`
 * (docs/adr/0018), and therefore one ref segment — no slash, since the split
 * that gives a target its own slashes is what makes the last segment the id.
 *
 * Here beside `REF_NAME` rather than in `src/proposals.ts` because both ends
 * validate it: the container names ids on the announce wire, and the Fan-out
 * has to judge them without importing the container's half of the program.
 */
export const PROPOSAL_ID = /^[A-Za-z0-9._-]+$/

/** The all-zeroes oid: creation when it is `oldOid`, deletion when `newOid`. */
export const ZERO_OID = '0'.repeat(40)

/**
 * Where a repository's Signer List lives (docs/adr/0012).
 *
 * A ref, and that is the whole mechanism: claiming a free name is pushing it,
 * granting is a commit that adds a line, revoking is a commit that removes one,
 * and reading it is `git ls-remote`. It is protocol rather than implementation
 * — a client types this name — so it lives here beside the paths, and so the
 * Index writer and the push path cannot spell it two ways.
 *
 * Under `refs/walgit/` rather than `refs/heads/`: it is not a branch, and a
 * clone should not check it out.
 */
export const SIGNERS_REF = 'refs/walgit/signers'

// ── Refusals ────────────────────────────────────────────────────────────────

/**
 * What a hook prints when IT failed rather than a rule refusing the push: the
 * store was unreachable, a disk was full, a bug. Distinct from a refusal's
 * `walgit: …` line because the two are told apart by callers that must not
 * read an outage as a verdict, `src/merge.ts` answers a refusal 422, which a
 * client does not retry, and a fault 503, which it should.
 */
export const HOOK_FAULT_PREFIX = 'walgit: internal error: '

/**
 * Every refusal walgit distinguishes. Aligned with the messages it emits.
 *
 * Counted by kind, never as an aggregate error rate, because the kinds mean
 * different things to whoever is reading:
 *
 *   - `size-cap`     a client pushing more than the instance allows — abuse, or
 *                    a misconfigured client
 *   - `collision`    a name already taken — a product signal about naming
 *   - `unauthorized` a bad or missing credential
 *   - `invalid`      a request walgit could not read at all — a malformed
 *                    history cursor, say. Not a thing that might have existed,
 *                    which is what separates it from `not-found`
 *   - `edge`         walgit did not refuse; something in front of it did. This
 *                    one is a BUG SIGNAL: every refusal walgit means to make it
 *                    should make itself, with an explanation. Absorbing it into
 *                    a general error count is how it would stay invisible.
 */
export type RejectKind =
  | 'size-cap'
  | 'collision'
  | 'unauthorized'
  | 'invalid'
  | 'not-found'
  | 'unavailable'
  | 'edge'
  | 'other'

/**
 * The kinds the container itself can name in `REJECT_HEADER`.
 *
 * `edge` is excluded by construction — it means "something in front of walgit
 * refused", which the thing in front is the only one able to observe — and
 * `other` is the Worker's fallback for a kind it does not recognise, never a
 * kind anything sets deliberately. Stating the subset as a type is the point:
 * it used to be a second, shorter hand-maintained union in `src/http.ts`, and
 * nothing checked that the two lists stayed related.
 */
export type ContainerRejectKind = Exclude<RejectKind, 'edge' | 'other'>

/** An unrecognised kind becomes `other` rather than a new column nobody reads. */
const KINDS = new Set<RejectKind>([
  'size-cap',
  'collision',
  'unauthorized',
  'invalid',
  'not-found',
  'unavailable',
  'edge',
  'other',
])

export function normalizeReject(value: string): RejectKind {
  const kind = value.trim().toLowerCase()
  return KINDS.has(kind as RejectKind) ? (kind as RejectKind) : 'other'
}
