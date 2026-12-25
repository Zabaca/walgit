#!/usr/bin/env bun
/**
 * The single entry point both hooks exec into.
 *
 * Exit codes are the contract with git, and therefore with the client:
 *
 *   - `pre-receive` non-zero  → the push is rejected before any ref moves.
 *   - `reference-transaction prepared` non-zero → git aborts the staged ref
 *     transaction and the push is rejected.
 *   - zero from either → git proceeds, and from `prepared` that means the push
 *     will be acknowledged. Exiting zero without a published WAL entry is the
 *     single failure this project exists to prevent, so every unexpected error
 *     here is fatal rather than logged.
 */

import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { capabilitiesFrom } from '../shared/capabilities'
import {
  HOOK_FAULT_PREFIX,
  MOVE_PROTECTED_ENV,
  PUSHER_ENV,
  REFUSE_ENV,
  ZERO_OID,
} from '../shared/protocol'
import { detachedStdio } from './detached-log'
import { publishConfigFromEnv } from './announce'
import { appendOnlyEnabled, checkAppendOnly } from './append-only'
import { configuredThreshold, isCompactionDue } from './compact'
import { checkSize, limitsEnforced, limitsOf, liveBytes } from './limits'
import {
  clearPending,
  invocationId,
  markConsumed,
  markPublished,
  readPending,
  sweepPending,
} from './pending'
import { privateReposEnabled } from './private'
import { protectedBranchesFrom, protectedRefusal } from './protected-branches'
import {
  checkProposalRefs,
  gitAncestry,
  gitObjectType,
  mergedProposals,
  proposalsEnabled,
} from './proposals'
import {
  establishSigner,
  parseRefChanges,
  preReceive,
  publishPush,
  quarantinePack,
  type PublishResult,
} from './push'
import {
  checkSignerAllowed,
  checkSignerList,
  describeSigner,
  gitListSource,
  nameTaken,
  parseLetIn,
  signerListsEnabled,
} from './signers'
import { requireStore, storeFromEnv } from './store-env'
import { loadIndex, type LoadedIndex, type RefChange } from '../shared/wal-index'

const hook = process.argv[2]
const phase = process.argv[3]
const gitDir = path.resolve(process.env.GIT_DIR ?? '.')
const repoId = process.env.WALGIT_REPO_ID ?? path.basename(gitDir).replace(/\.git$/, '')

/**
 * Test-only kill points, off unless `WALGIT_FAULT` is set. The fault-injection
 * suite needs to stop the process at named moments on this path; simulating
 * them from outside would race the very window being tested.
 */
function fault(point: string): void {
  if (process.env.WALGIT_FAULT === point) {
    process.stderr.write(`walgit: fault injected at ${point}\n`)
    process.exit(9)
  }
}

/**
 * Test-only widening of the window between `pre-receive` finishing and
 * `reference-transaction` running, off unless `WALGIT_STALL_MS` is set. The
 * hand-off race between two `git-receive-pack` invocations is a real race with
 * a window measured in milliseconds; a test that waits for it to happen by luck
 * is a test that passes for the wrong reason.
 */
async function stall(): Promise<void> {
  const ms = Number(process.env.WALGIT_STALL_MS ?? '')
  if (Number.isFinite(ms) && ms > 0) await Bun.sleep(ms)
}

async function main(): Promise<number> {
  const stdin = await Bun.stdin.text()

  if (hook === 'pre-receive') {
    // A refusal the front door already reached, spoken here (`src/rate-limit.ts`).
    //
    // FIRST, above every verdict below it, because it is the only one not about
    // this push's contents: the per-source window was judged before a byte of
    // the pack was read, and re-deciding anything under a verdict that has
    // already been taken would be work spent on a push that is not happening.
    //
    // It arrives as an environment variable rather than as a header because
    // this is a process git spawned three levels down, where a request does not
    // reach — and it is spoken HERE rather than answered as an HTTP status
    // because git reports a status on this route as `RPC failed; HTTP …`, which
    // reads as a transport fault and is retried. On stderr, so git puts it on
    // the sideband as `remote:` lines, exactly as a size cap's refusal arrives.
    const handed = (process.env[REFUSE_ENV] ?? '').trim()
    if (handed !== '') {
      process.stderr.write(`${handed}\n`)
      return 1
    }

    // Who signed this push, settled here and handed down. It is read in this
    // hook because this is the only one git shows the certificate to — the
    // blob lives in the push's quarantine and is gone by the time the refs
    // move — and it is settled at the TOP because a verdict that turns on the
    // Signer has to be reachable before the upload: reached after it, every
    // push it refused would leave an Orphan behind. It becomes the Provenance
    // the publish records, and the gate's input just below.
    //
    // Fail-open still (docs/adr/0011): a certificate that is missing, stale,
    // malformed or unverifiable, and an `ssh-keygen` that is absent or throws,
    // are all `null` here — and a `null` Signer is the anonymous push walgit
    // accepted before any of this existed. Its one exception is confined to a
    // repository that holds a Signer List, where `null` refuses, because
    // otherwise breaking verification would be how one bypasses the gate.
    //
    // Described here rather than at the one call that judges it, because the
    // publish judges it a second time and the certificate is gone by then: the
    // three-way answer rides down through the pending record.
    const signer = describeSigner(establishSigner())
    const changes = parseRefChanges(stdin).filter((c) => c.ref.startsWith('refs/'))

    const quarantineDir = process.env.GIT_QUARANTINE_PATH || process.env.GIT_OBJECT_DIRECTORY
    const store = requireStore()

    // The Index, read at most once for the whole hook and only by a verdict
    // that needs it. Two of them do — ownership needs the list this name
    // already holds, and the size cap needs the repository's current total —
    // and reading it twice would let them judge one push against two different
    // states of the log for no reason either could explain.
    let loaded: LoadedIndex | null = null
    const index = async () => (loaded ??= await loadIndex(store, repoId)).index

    // Ownership, FIRST, and before the store is written to: while a repository
    // holds a Signer List, a push not signed by a listed key is refused
    // (docs/adr/0012). It leads the verdicts because every one below it is
    // about WHAT was pushed, and telling a stranger their push would rewrite a
    // branch — advice they cannot act on, because they may not push here at
    // all — is a refusal that sends them somewhere there is nothing to find.
    //
    // The list that judges is the one that stood BEFORE this push, which is
    // what makes a grant govern the next push rather than its own. Off entirely
    // without the flag, and on an unclaimed name it refuses nothing.
    //
    // Asked here and asked AGAIN at the compare-and-swap that publishes: this
    // answer is read before the pack uploads, so it can be stale by the time
    // the push lands. Here is where a refusal is free; there is where it is
    // true. See `publishPush`.
    if (signerListsEnabled()) {
      const held = await index()
      const claim = held.claim
      // Who the front door let in, where the server admits keys (docs/adr/0032).
      // A key making a free name is judged by the list this push writes, so that
      // one is read first.
      const letIn = parseLetIn(process.env[PUSHER_ENV])
      const taken = nameTaken(held)
      let listWritten: string[] | null = null
      if (letIn?.kind === 'key' && !claim && !taken) {
        const written = checkSignerList(repoId, changes, gitListSource(gitDir))
        if (!written.ok) {
          process.stderr.write(`${written.message}\n`)
          return 1
        }
        listWritten = written.signers
      }
      // Proposals widen this one verdict and nothing else (docs/adr/0018): a
      // push whose refs are ALL under `refs/walgit/proposals/` is judged by who
      // may READ this name rather than by who may write it. The Reader List
      // comes off the same Claim the Signer List does, so both halves of the
      // question are answered from one reading of the Index.
      const verdict = checkSignerAllowed(
        repoId,
        signer,
        claim?.signers ?? null,
        changes,
        'pre-receive',
        {
          enabled: proposalsEnabled(),
          privateRepos: privateReposEnabled(process.env),
          readers: claim?.readers ?? null,
        },
        { letIn, taken, listWritten },
      )
      if (!verdict.ok) {
        process.stderr.write(`${verdict.message}\n`)
        return 1
      }
    }

    // Protected branches (docs/adr/0031): may this credential move these refs
    // at all. Beside the ownership gate because it too is about who is pushing
    // rather than what, and before the upload for the same reason. Unlike that
    // gate it is NOT asked again at the publish: a Signer List is read from the
    // Index and can change while the pack uploads, whereas both inputs here are
    // fixed for the life of the push (this process's environment, and the
    // credential of the request the handler already judged).
    if (process.env[MOVE_PROTECTED_ENV] !== '1') {
      const protectedBranches = protectedBranchesFrom(process.env.WALGIT_PROTECTED_BRANCHES)
      const refusal =
        protectedBranches &&
        protectedRefusal(
          protectedBranches,
          repoId,
          changes.map((change) => change.ref),
          'Nothing in this push was applied. Push a branch of your own instead: git push <remote> HEAD:refs/heads/<your-branch>',
        )
      if (refusal) {
        process.stderr.write(`${refusal}\n`)
        return 1
      }
    }

    // Is what was pushed into the Proposal namespace a Proposal this host will
    // hold — an existing branch as its target, a target that IS a branch, and a
    // commit at its tip (docs/adr/0018)? Judged on the flag alone and for every
    // pusher, the owner included: append-only means a ref written here can
    // never be removed, so junk is refused before it is stored or never.
    //
    // Above append-only and below the gate for the same reason each of those
    // sits where it does: a stranger who may not push here at all is told that
    // first, and everything after it is about WHAT was pushed.
    if (proposalsEnabled()) {
      const verdict = checkProposalRefs(repoId, changes, {
        refs: (await index()).refs,
        objectType: gitObjectType(gitDir),
      })
      if (!verdict.ok) {
        process.stderr.write(`${verdict.message}\n`)
        return 1
      }
    }

    // Append-only, for the same reason at the same moment: a push that will be
    // refused must not cost an object-store write. git's own deny rules run
    // after this hook, so leaving it to them would upload a pack nothing will
    // ever reference.
    if (appendOnlyEnabled()) {
      const verdict = checkAppendOnly(gitDir, repoId, changes)
      if (!verdict.ok) {
        process.stderr.write(`${verdict.message}\n`)
        return 1
      }
    }

    // The Signer List this push WRITES, resolved here for the same reason and
    // at the same moment. Two of its answers refuse the push — a list that is
    // empty, and one walgit cannot read — and both have to be reachable before
    // the upload or every push they refused would leave an Orphan behind. The
    // third answer is the list itself, which rides down to the compare-and-swap
    // that publishes the ref move.
    //
    // Below the gate, deliberately: whether a stranger's list is well-formed is
    // not the answer a stranger needs. Without the flag `refs/walgit/signers`
    // is an ordinary ref like any other.
    //
    // The Reader List rides the same reading, and only where the deployment
    // sets the Private seed: the derived copy is maintained under that flag as
    // the Claim is maintained under this one (docs/adr/0026). A deployment not
    // doing Private repositories never reads `readers`, so it never refuses a
    // push over a file it would do nothing with.
    let signerList: string[] | null = null
    let readerList: string[] | null = null
    if (signerListsEnabled()) {
      const verdict = checkSignerList(repoId, changes, gitListSource(gitDir), {
        readers: privateReposEnabled(process.env),
        admitsKeys: parseLetIn(process.env[PUSHER_ENV]) !== null,
      })
      if (!verdict.ok) {
        process.stderr.write(`${verdict.message}\n`)
        return 1
      }
      signerList = verdict.signers
      readerList = verdict.readers
    }

    // Size, for the same reason and at the same moment. The pack is in the
    // quarantine and its size is exact, so the answer costs one stat and (only
    // when a repository total is configured) one index read — against the ~37 s
    // an oversized push otherwise spends uploading before the EDGE refuses it
    // with something that reads like a dropped connection. See src/limits.ts.
    // This is a separate OS process git spawns per hook, with its own
    // `process.env` — so the read is here rather than threaded through
    // `PreReceiveContext`, and it is the same derivation the three documents
    // state their caps from.
    const limits = limitsOf(capabilitiesFrom(process.env))
    if (limitsEnforced(limits)) {
      const found = quarantineDir ? quarantinePack(quarantineDir) : null
      const pushBytes = found ? fs.statSync(found.pack).size : 0
      // Skipped for a ref-only push: it adds nothing, so neither cap can move.
      if (pushBytes > 0) {
        const repoBytes = limits.maxRepoBytes === null ? 0 : liveBytes(await index())
        const verdict = checkSize({ repoId, pushBytes, repoBytes, limits })
        if (!verdict.ok) {
          process.stderr.write(`${verdict.message}\n`)
          return 1
        }
      }
    }

    await preReceive({
      store,
      repoId,
      gitDir,
      quarantineDir,
      signer,
      signerList,
      readerList,
    })
    fault('after-upload')
    await stall()
    return 0
  }

  if (hook === 'reference-transaction') {
    const invocation = invocationId()
    const pending = readPending(gitDir, invocation)
    // No pending record for THIS `git-receive-pack` means this ref update did
    // not come from a push — an administrative edit on this node. It has
    // nothing to publish, and publishing it would let a stale cache overwrite
    // the index. A concurrent push's record is invisible here by construction,
    // which is the whole point of keying the record by invocation.
    if (!pending) return 0

    if (phase === 'committed') return 0
    if (phase === 'aborted') {
      if (pending.entry && !pending.consumed) {
        // The uploaded pack is now unreferenced. It is not lost: `findOrphans`
        // recovers it by diffing the WAL prefix against index.json.
        process.stderr.write(`walgit: push rejected; orphaned WAL object ${pending.entry.key}\n`)
        markConsumed(gitDir, invocation)
      }
      // The record is deliberately NOT deleted here: a push whose refs arrive
      // in several transactions still has transactions to come, and a deleted
      // record would make the next one look like an administrative edit — the
      // silent acknowledgement this path exists to prevent. `post-receive` and
      // the sweep clean up.
      return 0
    }
    if (phase !== 'prepared') return 0

    const changes = parseRefChanges(stdin).filter((c) => c.ref.startsWith('refs/'))
    if (changes.length === 0) return 0

    fault('before-cas')
    const store = requireStore()
    // The pack belongs to the first transaction that publishes; later ones in
    // the same push carry ref changes only — but they carry the same Signer and
    // the same Signer List, because they are the same push. Dropping the Signer
    // here would attribute the first ref of a multi-ref push and silently leave
    // the rest anonymous; dropping the list would lose a claim outright
    // whenever git happened to move the list ref in a later transaction than
    // the one that published the pack. `applyClaim` is what keeps carrying it
    // in every transaction from writing it in the wrong one. The Signer rides
    // along for the third reason: the publish re-asks the ownership question,
    // and a later transaction dropping it would be judged as an anonymous push.
    const toPublish = pending.consumed
      ? {
          entry: null,
          provenance: pending.provenance,
          claim: pending.claim,
          signer: pending.signer,
          published: pending.published,
        }
      : pending
    const result = await publishPush(store, repoId, toPublish, changes, {
      signerLists: signerListsEnabled(),
      letIn: parseLetIn(process.env[PUSHER_ENV]),
      proposals: {
        enabled: proposalsEnabled(),
        privateRepos: privateReposEnabled(process.env),
      },
    })
    if (!result.ok) {
      process.stderr.write(`${publishRefusal(result)}\n`)
      return 1
    }
    if (toPublish.entry) markConsumed(gitDir, invocation)
    markPublished(gitDir, changes, invocation)
    fault('after-cas')
    return 0
  }

  if (hook === 'post-receive') {
    // Everything below is best-effort by construction: the push is already
    // acknowledged, so a failure here must be invisible to the client.
    clearPending(gitDir, invocationId())
    sweepPending(gitDir)

    // Ref events, announced here and not from `reference-transaction`, because
    // here is the first moment the push is certainly durable: git only runs
    // this hook once the ref transaction committed, which is only once the
    // compare-and-swap on index.json won. A push that lost it is rejected and
    // never reaches this line, so nobody is ever told about one. See
    // src/announce.ts, which swallows every failure for the same reason the
    // rest of this branch does.
    // The push webhook (shared/webhook.ts) rides the same detached announcer,
    // so a deployment with either configured spawns it and one with neither
    // pays nothing.
    const announceTo = publishConfigFromEnv()
    if (announceTo) {
      const changes = parseRefChanges(stdin).filter((c) => c.ref.startsWith('refs/'))
      // What this push MERGED rides the same announcement (docs/adr/0018), so a
      // Watcher on `main` learns a Proposal landed from the move rather than by
      // reading the Proposal list again. Computed HERE and not in the detached
      // announcer because this is where the Cache and the repository's own
      // environment are — and computed at all only when a branch moved on a
      // deployment taking Proposals, so a push on every other deployment pays
      // nothing.
      if (changes.length > 0) spawnAnnounce(repoId, changes, await mergedForAnnounce(changes))
    }
    try {
      const store = storeFromEnv()
      if (!store) return 0
      const { index } = await loadIndex(store, repoId)
      if (!isCompactionDue(index, configuredThreshold())) return 0
      // Detached and disowned: `post-receive` holds the client's connection
      // open until it exits, so this hook must exit now, not when the repack
      // finishes. The lease in `compact.ts` is what keeps two of these from
      // repacking the same repository at once.
      // Its log lines go where an operator can read them (`detached-log.ts`).
      const log = detachedStdio()
      try {
        const child = spawn(
          process.execPath,
          [path.join(import.meta.dir, 'compact-main.ts'), gitDir, repoId],
          { detached: true, stdio: log.stdio },
        )
        child.unref()
      } finally {
        log.close()
      }
    } catch (err) {
      process.stderr.write(`walgit: compaction not scheduled: ${(err as Error).message}\n`)
    }
    return 0
  }

  process.stderr.write(`walgit: unknown hook ${hook}\n`)
  return 1
}

try {
  process.exit(await main())
} catch (err) {
  // A fault, not a refusal: marked so the host's own merge can tell them apart.
  process.stderr.write(`${HOOK_FAULT_PREFIX}${(err as Error).message}\n`)
  process.exit(1)
}

/**
 * What a refused publish says, in the words its own reason earned.
 *
 * The ownership refusal carries its message from the gate rather than being
 * reworded here, because it IS the gate's refusal — reached late, but the same
 * one, and an agent that met it in `pre-receive` yesterday must not have to
 * recognise a second spelling of it today. Calling it a ref conflict would be
 * worse than terse: it would send the pusher to fetch and rebase, which cannot
 * help, and would hide that the name is now held.
 */
function publishRefusal(result: Extract<PublishResult, { ok: false }>): string {
  switch (result.reason) {
    case 'ref-conflict':
      return (
        `walgit: ${result.ref} moved under this push (index has ${result.actual}, ` +
        `push expected ${result.expected}) — fetch and retry`
      )
    case 'not-allowed':
      return result.message
    case 'contended':
      return 'walgit: the write-ahead log stayed contended — retry the push'
    case 'deleting':
      return 'walgit: this repository is being deleted — push to a new name'
  }
}

/**
 * The Proposals this push merged, per branch it moved — or nothing.
 *
 * Best-effort like everything else in `post-receive`: a failure here costs one
 * announcement its `merged` field, never the push and never the announcement.
 * The refs come from the Index (a Proposal pushed to another node is still this
 * repository's) and ancestry from the Cache, which is the split
 * `GET /<name>.git/proposals` already reads Merged through — a commit this disk
 * does not hold reads as NOT merged, never as merged.
 */
async function mergedForAnnounce(changes: readonly RefChange[]): Promise<Record<string, string[]>> {
  if (!proposalsEnabled()) return {}
  // A push that moved no branch merged nothing, whatever this repository holds,
  // so the Index is not read at all for a Proposal push or a deletion.
  const moved = changes.some(
    (change) => change.ref.startsWith('refs/heads/') && change.newOid !== ZERO_OID,
  )
  if (!moved) return {}
  try {
    const store = storeFromEnv()
    if (!store) return {}
    const { index } = await loadIndex(store, repoId)
    return mergedProposals(changes, index.refs, gitAncestry(gitDir))
  } catch (err) {
    process.stderr.write(`walgit: merged Proposals not computed: ${(err as Error).message}\n`)
    return {}
  }
}

/**
 * Hand the announcement to a detached process and return.
 *
 * `post-receive` holds the client's connection until it exits, so the
 * announcement must not be awaited here: a fan-out that is slow or unreachable
 * would be paid for by the pusher, on the path this project keeps fast. The
 * refs are handed over in a file the announcer reads and deletes; a pipe to a
 * disowned child would keep this process alive to write it.
 *
 * A spawn that fails is logged and dropped, like every other failure in
 * `post-receive`: the push is already durable and `index.json` already holds
 * what this would have announced, so a subscriber's next handshake reads it
 * there anyway.
 */
function spawnAnnounce(
  repo: string,
  changes: readonly RefChange[],
  merged: Readonly<Record<string, string[]>>,
): void {
  // The payload travels in a file, not in argv. It used to be one JSON
  // argument, and Linux caps a single argument at 128 KiB: a push that moved
  // ~900 refs (`git push --mirror` of a repository with many tags) made the
  // spawn fail with E2BIG, the catch below logged it, and every ref-event and
  // every webhook for that push was silently lost. A file has no such limit;
  // the announcer reads it and deletes it first thing.
  let file: string | null = null
  try {
    file = path.join(
      os.tmpdir(),
      `walgit-announce-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
    )
    fs.writeFileSync(file, JSON.stringify({ repo, changes, merged }), { mode: 0o600 })
    // Its streams are not this hook's (that pipe is the pusher's terminal, and
    // holding it would hold the push): what it logs, a webhook given up on or
    // a delivery budget spent, is appended where the server forwards it to the
    // container's log (`detached-log.ts`).
    const log = detachedStdio()
    try {
      const child = spawn(
        process.execPath,
        [path.join(import.meta.dir, 'announce-main.ts'), file],
        {
          detached: true,
          stdio: log.stdio,
        },
      )
      child.unref()
    } finally {
      log.close()
    }
  } catch (err) {
    if (file) fs.rmSync(file, { force: true })
    process.stderr.write(`walgit: ref-event announce not spawned: ${(err as Error).message}\n`)
  }
}
