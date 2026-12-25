#!/usr/bin/env bun
/**
 * The smart-HTTP process — the only front door, and the container's only
 * process.
 *
 * It serves the bare repos under WALGIT_REPOS_DIR and goes through src/repo.ts
 * to decide which repo a request means. There used to be a second door (sshd
 * running a forced command), which is what put walgit on a Fly machine with a
 * dedicated IPv4: SSH needs raw inbound TCP. Dropping it is what let the app
 * move onto a Cloudflare Container, where the Worker in worker/index.ts proxies
 * straight to this port.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { capabilitiesFrom } from '../shared/capabilities'
import { EDGE_BODY_LIMIT_BYTES, flagEnabled, positiveNumber, pushCapAdvice } from '../shared/policy'
import { BOOT_MARKER } from '../shared/container-snapshot'
import { parseTokens } from '../shared/credentials'
import { scopedTokenMaxLifetime, tokenPublicKeysConfigError } from '../shared/scoped-token'
import { createAdminOps } from './admin'
import { admittedKeysAsked, admittedKeysProblems } from './admitted-keys'
import { checkMergeable, createMergeOps } from './merge'
import { signerListsEnabled } from './signers'
import { announceConfigFromEnv, announceTokensRevoked } from './announce'
import { TokenRevocationReader } from '../shared/token-revocation'
import { archiveRev, compareRevs, listCommits, listTree, readBlob, statBlob } from './browse'
import { clearBootResidue } from './boot-residue'
import { forwardDetachedLog } from './detached-log'
import { ensureBareRepo } from './cache'
import { ensureCacheRoom, roomOptionsFromEnv, touchUsed } from './cache-evict'
import { archiveLimitsFromEnv, compareLimitsFromEnv } from './compute-gate'
import { configuredDeleteGraceMs } from './delete-repo'
import { publishUploadPackAtBoot } from './edge-refs'
import { configuredClaimedExpiryMs, configuredExpiryMs, expireRepos } from './expire'
import { createHttpHandler, type SweepOptions } from './http'
import { privateReposConfigError, privateReposEnabled, privateReposSeed } from './private'
import { protectedBranchesFrom } from './protected-branches'
import { gitAncestry, isProposalRef, listProposals } from './proposals'
import { type ResolvedRepo, resolveRepo } from './repo'
import { sshReadVerifier } from './ssh-signature'
import { runGitHttpBackend } from './git-backend'
import type { ObjectStore } from '../shared/store'
import { storeFromEnv } from './store-env'
import { syncRepo } from './sync'
import { lastPushOf } from '../shared/repo-list'
import { loadIndex } from '../shared/wal-index'

const reposDir = process.env.WALGIT_REPOS_DIR ?? '/srv/walgit/repos'

/**
 * `ensureBareRepo`, for a request: it also keeps the disk from filling.
 *
 * Here and not in `ensureBareRepo` because that function is shared with the
 * operator CLI, which materializes into a directory the operator chose, and
 * evicting "idle `*.git` directories beside it" there could remove somebody's
 * own repositories. This process owns `reposDir`, so this is the one place it is
 * safe to. Checked when a repository is first brought onto the disk (the moment
 * it grows) and otherwise at most every 30 seconds, one `statfs` each time.
 */
let lastRoomCheck = 0
function ensureCachedRepo(repo: ResolvedRepo): ResolvedRepo {
  const cold = !fs.existsSync(path.join(repo.dir, 'HEAD'))
  const at = Date.now()
  if (cold || at - lastRoomCheck > 30_000) {
    lastRoomCheck = at
    try {
      const made = ensureCacheRoom({
        reposDir,
        keep: path.basename(repo.dir),
        ...roomOptionsFromEnv(process.env),
      })
      if (made.evicted.length > 0 && !process.env.WALGIT_QUIET) {
        console.error(
          `walgit: the disk cache was low; removed ${made.evicted.length} idle repositor${made.evicted.length === 1 ? 'y' : 'ies'} (${made.evicted.slice(0, 5).join(', ')}${made.evicted.length > 5 ? ', …' : ''}), they are rebuilt from the log on next use`,
        )
      }
    } catch (err) {
      // Making room is a courtesy to the next request; this request goes on.
      if (!process.env.WALGIT_QUIET)
        console.error(`walgit: cache eviction failed: ${(err as Error).message}`)
    }
  }
  const ensured = ensureBareRepo(repo)
  touchUsed(ensured.dir)
  return ensured
}
const port = Number(process.env.PORT ?? 8080)

// Comma-separated so one deployment can rotate a credential without a window
// where neither the old nor the new token works. Read through the same parser
// the Worker uses for the event stream's tokens: a credential accepted by one
// door and not the other would be indistinguishable, from the client, from a
// wrong token.
const tokens = parseTokens(process.env.WALGIT_HTTP_TOKENS)

/**
 * What this deployment offers, and therefore what `GET /` is allowed to
 * promise. One read of one derivation (`shared/capabilities.ts`), which
 * `pre-receive` takes its caps from and the two edge documents state
 * themselves from — so the page cannot state a rule the push path does not
 * hold. Unset means unenforced, and unenforced limits are simply not
 * mentioned.
 *
 * Read once at boot rather than per request, and that is a property rather
 * than an oversight: a running process's environment is fixed, so re-reading
 * would not make it fresher. The Worker's `reconcileEnv` is what replaces this
 * container when a deploy changes a variable (shared/container-env.ts).
 */
const caps = capabilitiesFrom(process.env)

/**
 * Open to anyone, deliberately. This is the public service's whole shape: with
 * writes open there is nothing a credential could prove, so demanding one only
 * costs an agent a step. It is an explicit opt-in and NOT the absence of
 * tokens — `createHttpHandler` refuses to serve when neither is configured, so
 * a deployment that loses its secrets fails closed instead of opening to the
 * world. Off unless set, so every existing deployment is unchanged.
 *
 * The GATE reads the same field `GET /` states it from, rather than its own
 * `WALGIT_PUBLIC === '1'`. Those two spellings differed — `flagEnabled` takes
 * `1` or `true` (docs/adr/0010), the gate took only `1` — so a deployment
 * spelling it `true` had a front door demanding a credential under a page
 * saying none was needed. Which spelling is right is settled by `flagEnabled`
 * existing at all: it is there precisely so both halves read a boolean-ish
 * variable the same way.
 */
const isPublic = caps.publicAccess

/**
 * The one configuration this process will not boot with: a Private seed and no
 * Signer List flag (`src/private.ts`). Checked before anything is served, and
 * fatal, because the alternative is a deployment that advertises privacy and
 * silently records no Reader List at all — the same reason `createHttpHandler`
 * refuses to serve with neither tokens nor `WALGIT_PUBLIC`.
 */
const privateConfigError = privateReposConfigError(process.env)
/**
 * A server that admits keys (docs/adr/0032) never stops over what a key needs:
 * it says what is missing, lets nobody in by a key, and tokens go on.
 */
const keyed = admittedKeysAsked(process.env)
if (privateConfigError && !keyed) {
  console.error(privateConfigError)
  process.exit(1)
}

/**
 * The seed this deployment gates reads with, or `null`. Read through
 * `privateReposEnabled` rather than from the variable alone, so the flag the
 * Reader List depends on is part of the answer: a seed without
 * `WALGIT_SIGNER_LISTS` never reaches here, having been refused above.
 */
const privateSeed = privateReposEnabled(process.env) ? privateReposSeed(process.env) : null

/**
 * A malformed scoped-token key list (docs/adr/0021) is reported at boot and NOT
 * fatal: what it breaks is scoped tokens, which are then refused with a 503
 * naming the entry, while the admin credential keeps working. Taking every
 * clone down for a typo in a key the operator is only adding would be the
 * wrong blast radius.
 */
const tokenKeysError = tokenPublicKeysConfigError(process.env.WALGIT_TOKEN_PUBLIC_KEYS)
if (tokenKeysError) console.error(tokenKeysError)

/**
 * Protected branches (docs/adr/0031). A malformed value is said here, loudly,
 * and is not fatal: it protects more than it meant (`src/protected-branches.ts`),
 * so nothing that was to be protected is open, and every read still answers.
 */
const protectedBranches = protectedBranchesFrom(process.env.WALGIT_PROTECTED_BRANCHES)
for (const error of protectedBranches?.errors ?? []) console.error(error)

const store = storeFromEnv()
if (!store) {
  // Warned, not fatal: reads still work off the local cache, and a push is
  // refused by the hooks themselves rather than by guessing here.
  console.error(
    'walgit: no object store configured — pushes will be REFUSED (see src/store-env.ts)',
  )
}

/**
 * The second configuration this process will not boot with: read gating turned
 * on with nowhere to read a Reader List FROM.
 *
 * The Claim lives in the Index and the Index lives in the object store, so a
 * seeded deployment without one would answer the challenge, advertise
 * `namesCanBePrivate` on every document, and then serve every repository to
 * everyone — because "no Claim" and "no Reader List" are the same absence, and
 * absence is the switch. Fatal for the same reason the pairing above is: a
 * privacy promise nothing keeps is worse than a container that will not start.
 */
if (privateSeed && !store && !keyed) {
  console.error(
    'walgit: WALGIT_PRIVATE_REPOS is set with no object store configured. A Reader List is ' +
      'read from the Index, and without a store every repository would read as world-readable ' +
      'while this instance advertised Private ones: configure the store (see src/store-env.ts), ' +
      'or unset WALGIT_PRIVATE_REPOS.',
  )
  process.exit(1)
}

for (const problem of admittedKeysProblems(process.env, store !== null && store !== undefined)) {
  console.error(problem)
}

/**
 * The window, read once at boot from the same variable `GET /` renders its
 * retention promise from — so the page and the sweeper can never disagree.
 */
const expiryMs = configuredExpiryMs()
const claimedExpiryMs = configuredClaimedExpiryMs()

/**
 * What this process actually booted with, printed once.
 *
 * The policy above is read at boot, and that is correct for a process — but the
 * variables come from the WORKER (worker/index.ts forwards them), and the
 * Worker picks up a deploy the moment it lands while the container keeps the
 * environment it started with until it is restarted. A deploy that only
 * changes an env var therefore changes nothing in here, exits 0, and leaves the
 * edge stating a policy this process does not enforce: on 2026-08-29 the
 * landing page promised a 24-hour window while the container still had expiry
 * off and answered 404 to every sweep.
 *
 * There is no way to make one deploy reach both halves at once from in here.
 * What there is, is the difference between a drift that is visible and one that
 * is not — so the process says what it believes on the way up, and `wrangler
 * tail` answers "does the container agree with the page?" in one line instead
 * of by inference from a missing paragraph.
 */
console.log(
  `walgit boot: public=${isPublic} appendOnly=${caps.appendOnly} ` +
    `retentionHours=${caps.retentionHours ?? 'off'} ` +
    `claimedRetentionHours=${caps.claimedRetentionHours ?? 'off'} ` +
    `maxPush=${caps.maxPushBytes ?? 'unset'} maxRepo=${caps.maxRepoBytes ?? 'unset'} ` +
    `private=${caps.namesCanBePrivate} ` +
    `perSource=${
      caps.sourceLimited
        ? `${caps.maxNewReposPerSource ?? '-'} repos/${caps.maxPushesPerSource ?? '-'} pushes/${caps.maxPushBytesPerSource ?? '-'} bytes per ${caps.rateWindowSeconds}s`
        : 'off'
    } ` +
    (protectedBranches ? `protected=${protectedBranches.summary} ` : '') +
    `store=${store ? 'configured' : 'MISSING'}`,
)

/** One reader for the process's life, so an unchanged Index costs a 304. */
function revocationLookup(logStore: ObjectStore): (repoId: string) => Promise<string | null> {
  const reader = new TokenRevocationReader()
  return (repoId) => reader.validSince(logStore, repoId)
}

/**
 * One sweep, for real. `--yes` is the CLI's opt-in because a human at a
 * terminal should have to ask; a scheduled sweep IS the asking, and a dry run
 * on a timer would collect nothing forever while looking healthy.
 *
 * Logged as well as returned: the Worker's scheduled handler prints the report
 * too, but this line is the one that survives in the container's own log when
 * the question is what the sweeper actually did.
 */
async function runSweep(logStore: ObjectStore, windowMs: number, opts: SweepOptions) {
  const result = await expireRepos(logStore, {
    windowMs,
    claimedWindowMs: claimedExpiryMs,
    collectOnly: opts.collectOnly,
    dryRun: false,
    reposDir,
  })
  console.log(
    `walgit expire${opts.collectOnly ? ' (collect only)' : ''}: ` +
      `collected ${result.collected.length}, retained ${result.retained.length}`,
  )
  return {
    collected: result.collected.map((o) => ({ repoId: o.repoId, reason: o.decision.reason })),
    retained: result.retained.length,
    windowMs: result.windowMs,
    claimedWindowMs: result.claimedWindowMs,
    collectOnly: result.collectOnly,
  }
}

// The ref-event stream, when configured: a token revocation is announced to
// it so held sockets close (`src/admin.ts`). Pushes announce from the hooks.
const announceTo = announceConfigFromEnv()

let handler
try {
  handler = createHttpHandler({
    reposDir,
    tokens,
    public: isPublic,
    scopedTokenKeys: process.env.WALGIT_TOKEN_PUBLIC_KEYS,
    scopedTokenMaxLifetimeSeconds: scopedTokenMaxLifetime(
      process.env.WALGIT_TOKEN_MAX_LIFETIME_SECONDS,
    ),
    // A scoped token is refused once its repository's tokens are revoked
    // (`shared/token-revocation.ts`), read from the Index on every request.
    //
    // With no store the check cannot be made, and a token that cannot be checked
    // is refused (503) rather than waved through: the lookup says so.
    tokensValidSince: store
      ? revocationLookup(store)
      : async () => {
          throw new Error(
            'no object store is configured here, so token revocation cannot be checked',
          )
        },
    ensureRepo: ensureCachedRepo,
    syncRepo: (repo) => syncRepo(store, repo),
    runBackend: runGitHttpBackend,
    // Without a store no key is let in, so no document may say one is.
    capabilities: store ? caps : { ...caps, admittedKeys: false },
    admittedKeys: process.env.WALGIT_ADMITTED_KEYS,
    compareLimits: compareLimitsFromEnv(process.env),
    // The largest `op=archive` answer and how many are built at once
    // (src/http.ts). Read here and not through `capabilitiesFrom`: they bound
    // one read and are nothing the instruction pages promise.
    maxArchiveBytes: positiveNumber(process.env.WALGIT_MAX_ARCHIVE_BYTES) ?? undefined,
    archiveLimits: archiveLimitsFromEnv(process.env),
    // Create, delete and measure one repository for a server holding the admin
    // credential (`src/admin.ts`). Absent without a store, where there is no
    // Index to claim a name in; the handler also withholds the routes from a
    // deployment with no admin credential configured.
    admin:
      store && caps.admin
        ? createAdminOps({
            store,
            ensureRepo: ensureCachedRepo,
            syncRepo: (repo) => syncRepo(store, repo),
            graceMs: configuredDeleteGraceMs(),
            ...(announceTo
              ? {
                  announceRevoked: (repoId: string, since: string) =>
                    announceTokensRevoked(announceTo, repoId, since),
                }
              : {}),
          })
        : undefined,
    // Merge one branch into another on request (`src/merge.ts`,
    // docs/adr/0022). Only where the deployment opted in AND there is a store:
    // the merge is a compare-and-swap on the Index, and the push it makes is
    // published there. The handler checks the same capability again, so the
    // route and the documents cannot disagree about whether it exists.
    merge:
      store && caps.merge
        ? createMergeOps({
            store,
            ensureRepo: ensureCachedRepo,
            syncRepo: (repo) => syncRepo(store, repo),
            signerLists: signerListsEnabled(),
            recordRequester: flagEnabled(process.env.WALGIT_MERGE_REQUESTED_BY),
            protectedBranches,
          })
        : undefined,
    // Only when there is both a log to sweep and a window to sweep by. An
    // instance with no retention configured has expiry off entirely, and the
    // endpoint should not exist for it — `expireRepos` would return an empty
    // report either way, but a deployment that cannot collect anything should
    // not answer as though it might.
    sweep: store && expiryMs !== null ? (opts) => runSweep(store, expiryMs, opts) : undefined,
    // Answered from the Index, so a ref-event handshake states what is
    // published rather than what this node's disk happens to hold. Absent
    // without a store, in which case there is nothing authoritative to read
    // and the endpoint should not exist.
    readRefs: store ? async (repoId) => (await loadIndex(store, repoId)).index.refs : undefined,
    // Who signed the pushes that put those refs where they are (docs/adr/0011),
    // and which keys the repository's Signer List names (docs/adr/0012). Both
    // absent when the Index has neither, which is every repository on a
    // deployment where nobody signs and nobody claims — the fields are optional
    // precisely so such an instance's index.json is unchanged, and this is
    // where that costs the reader nothing: `?? {}` for the map, and a `claim`
    // that stays undefined all the way out to a response that omits it.
    readProvenance: store
      ? async (repoId) => {
          const { index } = await loadIndex(store, repoId)
          return { provenance: index.provenance ?? {}, claim: index.claim }
        }
      : undefined,
    // What Proposals a repository holds, with `merged` derived (docs/adr/0018).
    //
    // Three reads, and each is from the only place that can answer it: the refs
    // and the provenance from the INDEX, because that is the source of truth
    // and a node's disk is a cache; ancestry from the CACHE, because the Index
    // holds no commits. Which is why the sync happens here rather than being
    // skipped as it is for the other JSON reads — a cold container has the refs
    // and none of the objects, and `merge-base` on a commit this disk has never
    // seen reads as "not merged", which is a wrong answer rather than a slow
    // one. `syncRepo` Materializes when reconcile reports objects missing.
    //
    // Absent without a store for the reason `readProvenance` is: the endpoint
    // should not exist where there is nothing authoritative behind it. Whether
    // the deployment OFFERS Proposals at all is the handler's check, against the
    // capability this same process advertises.
    readProposals: store
      ? async (repoId) => {
          const { index } = await loadIndex(store, repoId)
          // Nothing to walk, and nothing touched. A read must not bring a name
          // into existence — pushing is what does that — so a repository with
          // no Proposal ref is answered from the Index alone, without
          // `ensureBareRepo` creating a directory for whatever name was asked
          // about. It is also the common case: most repositories hold none.
          if (!Object.keys(index.refs).some(isProposalRef)) return []
          const repo = ensureCachedRepo(resolveRepo(reposDir, repoId))
          await syncRepo(store, repo)
          return listProposals(index.refs, index.provenance ?? {}, gitAncestry(repo.dir))
        }
      : undefined,
    // What a browse of one repository reads (`shared/browse.ts`): the refs and
    // the last push from the INDEX, because that is the source of truth and a
    // node's disk is a cache, and one level of a tree from the CACHE, because
    // the Index holds no objects. `null` from the Index reader is the name
    // nobody has pushed to — `loadIndex` reports that as a missing etag, which
    // is the one distinction an empty ref map cannot make and the one this
    // endpoint must not get wrong: a browse must not bring a name into
    // existence.
    //
    // Absent without a store for the reason `readProvenance` is: there is
    // nothing authoritative behind the endpoint, and it should not exist.
    // Whether the deployment OFFERS the web view at all is the handler's check,
    // against the capability this same process advertises.
    browse: store
      ? {
          readIndex: async (repoId) => {
            const { index, etag } = await loadIndex(store, repoId)
            return etag === null
              ? null
              : {
                  refs: index.refs,
                  lastPush: lastPushOf(index),
                  claimed: index.claim !== undefined,
                }
          },
          listTree: (repo, rev, path) => listTree(repo.dir, rev, path),
          statBlob: (repo, rev, path) => statBlob(repo.dir, rev, path),
          readBlob: (repo, rev, path) => readBlob(repo.dir, rev, path),
          listCommits: (repo, rev, before, limit) => listCommits(repo.dir, rev, before, limit),
          compare: (repo, base, head, limits) => compareRevs(repo.dir, base, head, limits),
          archive: (repo, rev, limits) => archiveRev(repo.dir, rev, limits),
          mergeable: (repo, base, head, limits) =>
            checkMergeable(repo.dir, base, head, limits.timeoutMs, limits.signal),
        }
      : undefined,
    // Read gating, and only where all three halves exist (docs/adr/0026): the
    // seed with the Signer List flag beside it, and a store to read the Reader
    // List out of. Without a store the Index cannot be read at all, and a gate
    // that answered "no Reader List" to every repository would be a privacy
    // promise nothing keeps — so such a deployment does no read gating and says
    // so by not answering the challenge either. `privateReposConfigError` above
    // has already refused to boot the one misconfiguration worth dying on.
    privateReads:
      privateSeed && store
        ? {
            seed: privateSeed,
            readClaim: async (repoId) => (await loadIndex(store, repoId)).index.claim,
            verifyRead: sshReadVerifier,
            // What lets the edge ask this process whether a subscriber may
            // read what it asked to watch (docs/adr/0026). The same secret the
            // push path announces with, read the same way — blank is unset, in
            // which case there is no event stream and nothing to ask.
            announceSecret: (process.env.WALGIT_EVENTS_TOKEN ?? '').trim() || undefined,
          }
        : undefined,
  })
} catch (err) {
  // Refusing to boot beats booting a half-configured git host — either an open
  // one, or one that answers every request with a 401 nobody can satisfy.
  console.error((err as Error).message)
  process.exit(1)
}

// Before the port opens, because the port opening is what the Durable Object
// takes to mean "ready": a disk restored from a snapshot can carry a dead
// push's hand-off record and a materialize lock, and no request may see either
// (src/boot-residue.ts). Logged only when it found something, which on a disk
// that was not restored is never.
const residue = clearBootResidue(reposDir)
// What the processes `post-receive` disowns have to say (a webhook given up on,
// a delivery budget spent, a failed compaction) reaches this process's log,
// which is the container's: they append to one file and this reads it
// (`src/detached-log.ts`). Named in the environment the hooks inherit; in the
// temp directory, so it is no part of the cache and no reason for a snapshot.
const detachedLog =
  process.env.WALGIT_DETACHED_LOG ?? path.join(os.tmpdir(), `walgit-detached-${process.pid}.log`)
process.env.WALGIT_DETACHED_LOG = detachedLog
forwardDetachedLog(detachedLog)
// After the residue goes, so clearing it does not read as a change: the stop
// compares the cache against this marker to decide whether a new snapshot is
// worth taking (`needsNewSnapshot`, shared/container-snapshot.ts).
try {
  fs.writeFileSync(BOOT_MARKER, reposDir)
} catch (err) {
  console.warn(`walgit: could not write ${BOOT_MARKER}: ${(err as Error).message}`)
}
if (residue.cleared.length > 0) {
  console.log(
    `walgit: cleared ${residue.cleared.length} stale lock/hand-off path(s) across ${residue.repos} cached repo(s)`,
  )
}

const server = Bun.serve({ port, idleTimeout: 0, fetch: handler })

// What this image's git advertises, published for the edge to answer ref
// checks with while this container sleeps (`src/edge-refs.ts`). After the
// listener is up and never awaited: the request that woke this container is
// served the ordinary way either way, and so is every one until this lands.
if (store) void publishUploadPackAtBoot(store)

// The container's idle stop is a SIGTERM (`stopContainer` in
// worker/durable-container.ts), and this process is PID 1, which the kernel
// exempts from every signal it has no handler for. Without this the stop was
// ignored, the container ran around the clock, and the Durable Object in front
// of it stayed awake polling it. Stop accepting, let the requests in flight
// finish, then exit — nothing durable is lost by going, since a push is
// acknowledged only once the log holds it. The Durable Object kills the
// container outright if this has not happened within its grace period.
process.on('SIGTERM', () => {
  console.log('walgit: SIGTERM, draining and exiting')
  void server.stop().finally(() => process.exit(0))
})
// Said once, at boot, where the configuration lives (`pushCapAdvice`).
const capAdvice = pushCapAdvice(
  caps.maxPushBytes,
  positiveNumber(process.env.WALGIT_EDGE_BODY_LIMIT_BYTES) ?? EDGE_BODY_LIMIT_BYTES,
)
if (capAdvice && !process.env.WALGIT_QUIET) console.warn(capAdvice)
console.log(`walgit smart-HTTP listening on :${port} (repos: ${reposDir})`)
