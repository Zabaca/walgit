/**
 * Signer Lists: a name can hold the keys allowed to push to it.
 *
 * A repository's list is an ordinary ref — `refs/walgit/signers` — whose tip
 * commit's tree holds a file named `signers`, one `SHA256:…` fingerprint per
 * line. That the mechanism is a ref settles four things with no new machinery
 * (docs/adr/0012): claiming a free name is pushing it, granting is a commit
 * that adds a line, revoking is a commit that removes one, and reading it is
 * `git ls-remote` or a clone.
 *
 * A commit chain rather than a ref pointing straight at a blob, and that was
 * measured rather than assumed: `git merge-base --is-ancestor <blob> <blob>`
 * exits 128 ("is a blob, not a commit"), and the append-only judge next door
 * reads any non-zero exit as a rewrite — so a blob-valued list could be created
 * once and never edited again. No grants, no revocations.
 *
 * There are two decisions here and they are deliberately separate, because they
 * are asked of different bytes and answer different questions:
 *
 *   - `checkSignerList` judges the list a push WRITES, and refuses two shapes
 *     that are both about LOSING a name rather than defending it — an EMPTY
 *     list, which would leave the name claimable by the next stranger, so a
 *     compromised key could give a name away rather than merely keep it; and an
 *     UNREADABLE one, which would leave an agent believing it holds a name it
 *     does not. Both are refused on claimed and unclaimed repositories alike,
 *     because both are wrong before ownership means anything.
 *   - `checkSignerAllowed` is the gate: while a repository HAS a list, a push
 *     not signed by a listed key is refused. It is pure over the Signer this
 *     push established, the list as it stood BEFORE this push, and the ref
 *     changes — no git, no store, no subprocess.
 *
 * **A grant governs the next push.** The list that judges a push is the one
 * that stood before it, which is what lets a single push move the list and a
 * branch together: the new list applies from the following push. The founding
 * push needs no exception, because an unclaimed name refuses nothing.
 *
 * The gate is fail-open's one exception, and it is confined to a claimed
 * repository (docs/adr/0011, docs/adr/0012). Everywhere else an unestablished
 * Signer is the anonymous push walgit has always accepted; here it refuses,
 * because otherwise breaking verification would be how one bypasses the gate.
 *
 * Off unless the instance turns it on, like append-only beside it: the package
 * ships every capability off, and this one deliberately does not ride
 * `WALGIT_PUSH_CERT_SEED` — a deployment that took signed pushes yesterday must
 * not acquire ownership today as a side effect.
 */

import { isFingerprint } from '../shared/provenance'
import { flagEnabled } from '../shared/policy'
import { SIGNERS_REF, ZERO_OID } from '../shared/protocol'
import { suggestName } from './append-only'
import { git } from './git'
import { readAllowed } from './private'
import { PROPOSALS_PREFIX, SIGNERS_TARGET, isProposalRef } from './proposals'
import { certificatePresented, signedPushEnabled, type PushCertEnv } from './push-cert'
import type { RefChange, WalIndex } from '../shared/wal-index'

/**
 * The env flag an instance sets to give its repositories Signer Lists.
 *
 * Turn it on beside `WALGIT_PUSH_CERT_SEED`, never without it. The seed is what
 * makes `git-receive-pack` advertise certificates at all, so with the flag on
 * and no seed every push to a claimed name is refused as unsigned and no client
 * can sign its way out — every claimed name on that deployment is unpushable
 * until the seed is set. Deliberately not enforced here: the gate refuses an
 * unestablished Signer precisely so that breaking verification is not the way
 * around it (docs/adr/0012), and an operator who unset the seed has broken
 * verification for everyone. Failing closed is loud and recoverable; failing
 * open would hand every claimed name back to the next stranger.
 */
export function signerListsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return flagEnabled(env.WALGIT_SIGNER_LISTS)
}

// ── The file ────────────────────────────────────────────────────────────────

export type ParsedList =
  | { ok: true; fingerprints: string[] }
  /** A line that is neither blank, a comment, nor a fingerprint. */
  | { ok: false; line: string; lineNumber: number }

/**
 * Read a `signers` file into the fingerprints it names.
 *
 * Blank lines and `#` comments are ignored, whitespace is trimmed, and
 * duplicates collapse to the first mention — an agent appending a key that is
 * already there has written a list that means what it looks like, not an error.
 *
 * A line that survives all of that and is still not a fingerprint fails the
 * WHOLE list rather than being skipped. Skipping is the tempting reading and it
 * is the dangerous one: a typo'd key would drop out silently, and the agent
 * that pushed it would believe it had granted access it had not. Refusing here
 * costs a retry; the lenient reading costs a name.
 *
 * A comment may trail a fingerprint (`SHA256:… # alice's laptop`), which is
 * free — `#` cannot occur in base64, so the two readings cannot collide.
 */
export function parseKeyList(text: string): ParsedList {
  const fingerprints: string[] = []
  const seen = new Set<string>()
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const entry = line.slice(0, commentAt(line)).trim()
    if (entry === '') continue
    if (!isFingerprint(entry)) return { ok: false, line: entry, lineNumber: i + 1 }
    if (seen.has(entry)) continue
    seen.add(entry)
    fingerprints.push(entry)
  }
  return { ok: true, fingerprints }
}

const commentAt = (line: string) => (line.includes('#') ? line.indexOf('#') : line.length)

// ── Finding the file ────────────────────────────────────────────────────────

export type ListFile =
  | { found: true; text: string }
  | {
      found: false
      /** Why not, in the words the refusal message repeats back to the pusher. */
      why: string
      /**
       * Is this simply a commit with no such file in it, as opposed to a file
       * walgit could not read (a directory, one past the cap, a failed read)?
       *
       * Said as a field rather than inferred from `why`, because one caller
       * acts on the difference and matching on a sentence would make the copy
       * load-bearing: a missing `signers` is a refusal, while a missing
       * `readers` is the ordinary answer — presence is the switch, so a
       * repository without the file is world-readable rather than broken
       * (docs/adr/0026).
       */
      absent: boolean
    }

/**
 * Which of the two lists a tree holds — the keys that may PUSH to this name,
 * and the keys that may READ it (docs/adr/0026).
 *
 * Both live in the same commit on `refs/walgit/signers`, which is what lets a
 * Reader List inherit everything ownership already bought: writing it is a
 * signed push judged by the Signer List that stood before it, the Index carries
 * a derived copy beside the signers, and reading it is a clone. A second ref
 * would have needed a second authorization model for writes.
 */
export type ListName = 'signers' | 'readers'

/**
 * Read one of a tree's key lists out of the commit a push points the list ref
 * at — `signers`, and `readers` beside it (docs/adr/0026).
 *
 * Injected rather than called directly so every decision above it is testable
 * without a repository, a subprocess or a running git — the same seam
 * `push-cert.ts` puts in front of its blob reader and `announce.ts` puts in
 * front of `fetch`.
 */
export type ListSource = (oid: string, file: ListName) => ListFile

/**
 * The most a key list walgit will read, in bytes — the same cap for `signers`
 * and `readers`, because both end up in the same place — roughly a thousand
 * keys, which is far past any plausible list and far short of a problem.
 *
 * A cap is not optional here, for two reasons that are both about what the file
 * becomes. The resolved list is copied into `index.json`, the hottest object in
 * the system: it is re-read on every push and re-written in full by every
 * compare-and-swap, so a megabyte attached to it by an anonymous pusher is paid
 * for by every later push to that name, forever, with no way to take it off.
 * And reading an unbounded blob through a subprocess buffer is how a file gets
 * silently TRUNCATED into a list that is not the one the ref holds — which is
 * exactly the "a key drops out and nobody notices" failure the strict parser
 * below exists to prevent. Refusing early is the only reading that cannot lie.
 */
export const MAX_KEY_LIST_BYTES = 64 * 1024

/**
 * The real source: `git cat-file`, against the repository the hook runs in.
 *
 * The first call is `--batch-check` over BOTH questions at once — is the tip a
 * commit, and what is at that file's path in its tree — because git answers each input
 * line with `<sha> <type> <size>` or `<input> missing`, so one subprocess
 * distinguishes every failure this can have. That matters more than the
 * subprocess it saves: a refusal that could not tell "you pointed the ref at a
 * blob" from "your commit has no such file" from "your file is too big" would
 * send most of its readers looking in the wrong place, and the message is the
 * only documentation the agent being refused has.
 *
 * The size is read BEFORE the content, and nothing over the cap is read at all.
 * `git()` buffers a subprocess's output, and an oversized read there does not
 * reliably fail — it can return truncated bytes with a zero exit, which would
 * resolve a list the ref does not hold.
 *
 * Asked once per file, so a push that writes both lists re-asks about the tip.
 * That is one extra subprocess on the rarest push there is, and the alternative
 * — one batch over both paths — would make the answer for `readers` depend on a
 * reading done for `signers`, which is the coupling the two refusals differ on:
 * a missing `signers` refuses and a missing `readers` is the ordinary answer.
 *
 * The pushed objects are still in the quarantine when this runs, which needs no
 * special handling: git puts the quarantine on the hook's object path, so
 * `cat-file` sees them exactly as `merge-base` does in `append-only.ts`.
 */
export function gitListSource(gitDir: string): ListSource {
  return (oid, file) => {
    const checked = git(['cat-file', '--batch-check'], {
      gitDir,
      inheritObjects: true,
      input: `${oid}\n${oid}:${file}\n`,
    })
    const [tip, found] = checked.stdout.split('\n')
    if (checked.status !== 0 || tip === undefined || found === undefined) {
      return { found: false, absent: false, why: `git could not read ${SIGNERS_REF} at ${oid}` }
    }

    const tipType = batchCheckType(tip)
    if (tipType !== 'commit') {
      return {
        found: false,
        absent: false,
        why: `${SIGNERS_REF} points at ${tipType ?? 'no such object'}`,
      }
    }

    const fileType = batchCheckType(found)
    if (fileType === null) return { found: false, absent: true, why: noFile(file) }
    if (fileType !== 'blob') {
      return {
        found: false,
        absent: false,
        why: `\`${file}\` in that commit is a directory, not a file`,
      }
    }

    const size = batchCheckSize(found)
    // Not `absent`: the type already parsed as a blob, so a size that does not
    // is git answering in a shape this does not understand rather than a commit
    // without the file. Absence is the switch for `readers` — reading a
    // malformed line as "no Reader List" would open a repository, which is the
    // one direction this must never fail in.
    if (size === null) {
      return { found: false, absent: false, why: `git could not size \`${file}\` at ${oid}` }
    }
    if (size > MAX_KEY_LIST_BYTES) {
      return {
        found: false,
        absent: false,
        why:
          `the \`${file}\` file is ${size} bytes, and walgit reads at most ` +
          `${MAX_KEY_LIST_BYTES}`,
      }
    }

    const blob = git(['cat-file', 'blob'], {
      gitDir,
      inheritObjects: true,
      operands: [`${oid}:${file}`],
    })
    // It was there a moment ago and a git object is immutable, so this is a
    // read that failed rather than a file that is absent — and saying "add a
    // `signers` file" to someone who just pushed one is worse than saying
    // nothing.
    if (blob.status !== 0) {
      return {
        found: false,
        absent: false,
        why: `git could not read the \`${file}\` file at ${oid}`,
      }
    }
    return { found: true, text: blob.stdout }
  }
}

const noFile = (file: ListName) => `that commit has no file named \`${file}\` in it`

/** `<sha> <type> <size>` → the type; `<input> missing` → `null`. */
function batchCheckType(line: string): string | null {
  const type = line.trim().split(' ')[1]
  return type === undefined || type === 'missing' ? null : type
}

function batchCheckSize(line: string): number | null {
  const size = Number(line.trim().split(' ')[2])
  return Number.isSafeInteger(size) ? size : null
}

// ── The verdict ─────────────────────────────────────────────────────────────

/**
 * Every way a Signer List can refuse a push, across both decisions in this
 * file. One union rather than two so a caller — the hook, a test, a future
 * counter in front of the container — can name a refusal without knowing which
 * of the two questions produced it.
 */
export type RefusalKind =
  /** The push is signed, by a key the repository's list does not name. */
  | 'not-listed'
  /** The push carried no certificate at all, on a name that requires one. */
  | 'unsigned'
  /** It carried one walgit could not turn into a key. */
  | 'unverified'
  /** The list this push writes names nobody. */
  | 'empty-list'
  /** walgit could not read a list out of what this push wrote. */
  | 'unreadable-list'
  /** A key's push, signed by another key than the one it came in with. */
  | 'other-key'
  /** A key's push to a repository that is there without a list. */
  | 'closed'
  /** A key's first push to a free name, without a list that names it. */
  | 'unclaimed'

/** The two halves of it: what `checkSignerList` can say, and what the gate can. */
export type ListRefusal = Extract<RefusalKind, 'empty-list' | 'unreadable-list'>
export type GateRefusal = Exclude<RefusalKind, ListRefusal>

export type SignerListVerdict =
  | {
      ok: true
      /** The list this push writes, or `null` when it writes none. */
      signers: string[] | null
      /**
       * The Reader List this push writes, or `null` when the tree holds no
       * `readers` file — and `null` too whenever the caller did not ask for one,
       * which is every deployment without the Private seed (docs/adr/0026).
       *
       * `[]` is a value and not an absence: an empty Reader List is valid, and
       * it means "private, and only the Signers read it". Collapsing the two
       * would make a repository world-readable by writing a file that says the
       * opposite.
       */
      readers: string[] | null
    }
  | { ok: false; kind: ListRefusal; message: string }

/** What the caller wants resolved out of the tree, beyond the Signer List. */
export interface ListOptions {
  /**
   * Resolve the `readers` file too. Off unless the deployment sets the Private
   * seed (`privateReposEnabled`, `src/private.ts`): the derived copy in the
   * Index is maintained only while that is set, exactly as the Claim is only
   * maintained under the Signer List flag, and a deployment that is not doing
   * Private repositories must not start refusing pushes over a file it would
   * never act on.
   */
  readers?: boolean
  /**
   * The server admits keys (docs/adr/0032), where no `readers` file does not
   * mean world-readable, so a refusal does not say it.
   */
  admitsKeys?: boolean
}

/**
 * Judge what a push does to a repository's Signer List, and resolve it.
 *
 * One call answers both questions the caller has — *may this push land* and
 * *what should the Index record* — because they are one reading of one file,
 * and asking twice would let the answer that refuses and the answer that is
 * recorded come from different bytes.
 *
 * A push that does not touch the list ref is `{ ok: true, signers: null }`,
 * which is nearly every push. Deleting the ref is refused as `empty-list`: it
 * leaves the name with no list at all, which is the giving-away this refusal
 * exists to prevent, and is not distinguishable from it by anyone downstream.
 */
export function checkSignerList(
  repoId: string,
  changes: readonly RefChange[],
  read: ListSource,
  options: ListOptions = {},
): SignerListVerdict {
  // The last one wins, matching what the ref will hold: git applies a push's
  // updates in order, and a push naming one ref twice is a client bug rather
  // than a case with a meaning of its own.
  const moved = changes.filter((c) => c.ref === SIGNERS_REF).at(-1)
  if (!moved) return { ok: true, signers: null, readers: null }

  if (moved.newOid === ZERO_OID) {
    return refuse(repoId, 'empty-list', `this push deletes ${SIGNERS_REF}`, 'signers')
  }

  const file = read(moved.newOid, 'signers')
  if (!file.found) return refuse(repoId, 'unreadable-list', file.why, 'signers')

  const parsed = parseKeyList(file.text)
  if (!parsed.ok) {
    return refuse(repoId, 'unreadable-list', badLine(parsed), 'signers')
  }
  if (parsed.fingerprints.length === 0) {
    return refuse(repoId, 'empty-list', 'the file you pushed names no keys', 'signers')
  }

  // The Reader List, read out of the SAME commit and only after the Signer List
  // resolved. The order is the rule ADR-0026 states: a Reader List on a name
  // anyone can write to protects nothing, because the next stranger's push can
  // add themselves to it — so `readers` beside no readable `signers` is refused
  // as an unreadable list, which is exactly what the failure above already
  // says, in walgit's words, before this line is reached.
  const readers = options.readers ? readReaders(repoId, moved.newOid, read, options.admitsKeys) : null
  if (readers !== null && 'ok' in readers) return readers
  return { ok: true, signers: parsed.fingerprints, readers }
}

/**
 * The `readers` file, or `null` when the tree holds none — or a refusal.
 *
 * Absence is not a failure here and that is the whole switch: a repository is
 * Private if the file exists and world-readable if it does not, so the source's
 * "no such file" is the ordinary answer rather than an error. Every OTHER way
 * of not being able to read it — a directory, a file past the cap, a bad line —
 * refuses the push, because an unreadable Reader List would leave an agent
 * believing a repository is private when the host does not think so.
 */
function readReaders(
  repoId: string,
  oid: string,
  read: ListSource,
  admitsKeys = false,
): string[] | Extract<SignerListVerdict, { ok: false }> | null {
  const file = read(oid, 'readers')
  if (!file.found) {
    return file.absent ? null : refuse(repoId, 'unreadable-list', file.why, 'readers', admitsKeys)
  }
  const parsed = parseKeyList(file.text)
  // An empty Reader List is valid, unlike an empty Signer List: it loses
  // nothing, because Signers read without being listed (docs/adr/0026).
  if (!parsed.ok) {
    return refuse(repoId, 'unreadable-list', badLine(parsed), 'readers', admitsKeys)
  }
  return parsed.fingerprints
}

const badLine = (parsed: Extract<ParsedList, { ok: false }>): string =>
  `line ${parsed.lineNumber} is not a key fingerprint: ${JSON.stringify(parsed.line)}`

const refuse = (
  repoId: string,
  kind: ListRefusal,
  why: string,
  list: ListName,
  admitsKeys = false,
): Extract<SignerListVerdict, { ok: false }> => ({
  ok: false,
  kind,
  message: rejectionMessage(repoId, kind, why, list, admitsKeys),
})

/**
 * The message a refused list push reads. Product copy, like the append-only
 * one: it states what walgit found, the format it wanted, and the one thing to
 * do next — an agent that cannot act on a refusal has been told nothing.
 */
function rejectionMessage(
  repoId: string,
  kind: ListRefusal,
  why: string,
  list: ListName,
  admitsKeys: boolean,
): string {
  const what =
    list === 'readers'
      ? [
          `walgit could not read a Reader List out of what you pushed to ${SIGNERS_REF},`,
          `so it will not record one: an unreadable list would leave ${repoId} looking`,
          admitsKeys
            ? 'readable to keys the host would refuse.'
            : 'private to you and world-readable to the host.',
        ]
      : kind === 'empty-list'
        ? [
            `An empty Signer List would leave ${repoId} claimable by anyone, which is a`,
            'way to lose the name rather than a way to release it. To hand the name on,',
            'push a list naming the other key; to stop using it, simply stop pushing.',
          ]
        : [
            `walgit could not read a Signer List out of what you pushed to ${SIGNERS_REF},`,
            `so it will not record one: an unreadable list would leave ${repoId} looking`,
            'claimed to you and unclaimed to the host.',
          ]
  const format =
    list === 'readers'
      ? [
          'A Reader List is a file named `readers` in the SAME commit as `signers` on',
          `${SIGNERS_REF}, one SSH key fingerprint per line:`,
          '',
          '    # the agent that reads this',
          '    SHA256:BMBEMXbMBsnjXwgNs+86IiJrPgYlZEsWxaKZW/2/1dw',
          '',
          'Blank lines and `#` comments are ignored. A fingerprint is what',
          '`ssh-keygen -lf <key>` prints. An EMPTY `readers` file is valid and means the',
          ...(admitsKeys
            ? ['Signer List reads it and no other key; so does no `readers` file at all.']
            : [
                'Signer List reads it and nobody else; no `readers` file at all means the',
                'repository is world-readable, as every repository is until someone writes one.',
              ]),
        ]
      : [
          `A Signer List is a COMMIT on ${SIGNERS_REF} whose tree holds a file named`,
          '`signers`, one SSH key fingerprint per line:',
          '',
          '    # laptop',
          '    SHA256:BMBEMXbMBsnjXwgNs+86IiJrPgYlZEsWxaKZW/2/1dw',
          '',
          'Blank lines and `#` comments are ignored. A fingerprint is what',
          '`ssh-keygen -lf <key>` prints. List at least two keys if you can: there is no',
          'recovery path for a lost one.',
        ]
  return [
    `walgit: refused — ${why}.`,
    '',
    ...what,
    '',
    ...format,
    '',
    'Nothing was uploaded; the repository is unchanged.',
  ].join('\n')
}

// ── The gate ────────────────────────────────────────────────────────────────

/**
 * What `pre-receive` could establish about who made this push.
 *
 * Three answers where Provenance has two, and the third one is the reason this
 * type exists. `establishSigner` collapses every failure to `null` because a
 * `null` Signer is a push that lands (docs/adr/0011); on a claimed name the two
 * failures need different words, because *sign your push* and *your signature
 * did not verify* are different things to go and do. An agent handed the first
 * when the second is true re-sends the same failing signature.
 */
export type PushSigner =
  /** A certificate walgit verified, and the key it named. */
  | { kind: 'signed'; fingerprint: string }
  | {
      /** No certificate at all — the anonymous push walgit has always taken. */
      kind: 'unsigned'
      /**
       * Could this push have been signed at all — does the deployment set a
       * nonce seed?
       *
       * It changes no verdict and one sentence. With no seed `git-receive-pack`
       * never advertises the capability, so "push with `--signed=yes`" is
       * advice the pusher's own git refuses, and a claimed name on such a
       * deployment refuses everyone including whoever holds it. The gate still
       * refuses — failing open here is precisely the bypass ADR-0012 closes —
       * but the refusal names the misconfiguration instead of sending an agent
       * to retry something that cannot work.
       */
      signable: boolean
    }
  /**
   * A certificate walgit could not turn into a key: bad nonce, bad signature,
   * missing or throwing verifier.
   */
  | { kind: 'unverified' }

/**
 * Read the two answers together: the Signer `establishSigner` settled, and —
 * only when it settled nothing — whether there was a certificate to settle.
 *
 * The env read is deliberately second and deliberately narrow. Who signed is
 * still `establishSigner`'s answer and nothing here revisits it; this only
 * chooses which sentence an unestablished Signer is told.
 */
export function describeSigner(signer: string | null, env: PushCertEnv = process.env): PushSigner {
  if (signer !== null) return { kind: 'signed', fingerprint: signer }
  if (certificatePresented(env)) return { kind: 'unverified' }
  return { kind: 'unsigned', signable: signedPushEnabled(env) }
}

export type SignerGateVerdict = { ok: true } | { ok: false; kind: GateRefusal; message: string }

/** Who the front door let in, on a server that admits keys (docs/adr/0032). */
export type LetIn = { kind: 'admin' } | { kind: 'token' } | { kind: 'key'; fingerprint: string }

/** `PUSHER_ENV`, as the front door writes it. */
export function letInValue(letIn: LetIn): string {
  return letIn.kind === 'key' ? letIn.fingerprint : letIn.kind
}

/** Read back in a hook. `null` is unset: the server admits no keys. */
export function parseLetIn(value: string | undefined): LetIn | null {
  if (value === undefined || value === '') return null
  if (value === 'admin') return { kind: 'admin' }
  if (isFingerprint(value)) return { kind: 'key', fingerprint: value }
  // Anything else is judged by the list, as a one-repository token's list is.
  return { kind: 'token' }
}

/** What the gate is told on a server that admits keys, beside the list. */
export interface Pushed {
  letIn: LetIn | null
  /**
   * Is a name with no list already a repository? Asked of a key only, and
   * absent means yes.
   */
  taken?: boolean
  /** The list this push writes, which is how a key claims a free name. */
  listWritten?: readonly string[] | null
}

/**
 * Does this Index hold a repository other than what this push has published
 * of itself? `published` matters because git moves refs one at a time unless
 * asked for `--atomic`, so a first push's branch can land before its list.
 */
export function nameTaken(
  index: Pick<WalIndex, 'refs' | 'entries'>,
  published: Readonly<Record<string, string>> = {},
): boolean {
  if (Object.keys(published).length === 0) {
    return Object.keys(index.refs).length > 0 || index.entries.length > 0
  }
  return Object.entries(index.refs).some(([ref, oid]) => published[ref] !== oid)
}

/**
 * Which of the gate's two askings this is. It changes two sentences and no
 * verdict — the answer is the same function of the same three inputs either
 * way, and only what has already happened to the pusher's objects differs.
 *
 * `pre-receive` runs before the upload, so its refusal can truthfully end
 * "nothing was uploaded; the repository is unchanged". The publish runs after
 * the upload, on a push a moving list overtook mid-flight — and possibly after
 * an earlier transaction of that same push has already published a ref — so
 * both halves of that sentence would be a lie. A refusal that lies about what
 * it did with your objects is worse than one that says nothing.
 */
export type GateStage = 'pre-receive' | 'publish'

/**
 * What the gate needs to know about Proposals, which is everything about them
 * that is not already one of its three inputs (docs/adr/0018).
 *
 * The whole shape is passed rather than a precomputed "this push may propose",
 * because the gate is asked TWICE — once before the upload and once at the
 * compare-and-swap — and a boolean settled by each caller for itself is two
 * places the rule lives. Both callers hold these three facts already: the flag
 * from the environment, and the Reader List off the Claim they read the Signer
 * List from.
 */
export interface ProposalGate {
  /** `WALGIT_PROPOSALS` — off unless the deployment sets it. */
  enabled: boolean
  /** Is this deployment maintaining Reader Lists at all (`privateReposEnabled`)? */
  privateRepos: boolean
  /** The Reader List the Index holds, or `null` for a world-readable name. */
  readers?: readonly string[] | null
}

/**
 * May this push be let past the Signer List because every ref it writes is a
 * Proposal, and its Signer may READ this repository?
 *
 * Three conditions, and each one is load-bearing:
 *
 *   - **Every** ref, not some. git shows the hook a push's refs together and
 *     publishes them across several transactions, so a push allowed for its
 *     Proposal would land whatever branch was pushed beside it.
 *   - **Signed**, verified — never an unestablished Signer. A Proposal nobody
 *     can be attributed to is a permanent anonymous write to a name that
 *     refuses strangers, which is the whole of what ADR-0012 bought.
 *   - **Readable by them**, through `readAllowed` — the same function the clone
 *     and the Provenance Read are judged by, because "whoever may read may
 *     propose" is one rule and a second copy of it would be a second answer.
 *     On a world-readable name that is anyone who signed; on a Private one it
 *     is the Reader List and the Signers.
 *
 * The shape of the ref is deliberately not asked here — `checkProposalRefs`
 * (`src/proposals.ts`) judges whether a Proposal is one the host will hold, and
 * it runs in `pre-receive` beside this. Folding it in would give this pure
 * function a git subprocess and an Index read.
 */
function mayPropose(
  signer: PushSigner,
  claimed: readonly string[],
  changes: readonly RefChange[],
  proposals: ProposalGate,
): boolean {
  if (changes.length === 0 || !changes.every((c) => isProposalRef(c.ref))) return false
  return proposalsOpenTo(signer, claimed, proposals)
}

/**
 * The same three conditions minus the refs, so the refusal can ask whether this
 * pusher has the Proposal door at all before offering it one.
 *
 * Split rather than duplicated: a remedy naming a door this deployment does not
 * open, or one this key would be refused at, is worse than the terse remedy it
 * replaces — an agent acts on it and is refused a second time.
 */
function proposalsOpenTo(
  signer: PushSigner,
  claimed: readonly string[],
  proposals: ProposalGate,
): boolean {
  if (!proposals.enabled) return false
  if (signer.kind !== 'signed') return false
  return readAllowed({
    enabled: proposals.privateRepos,
    claim: {
      signers: [...claimed],
      ...(proposals.readers ? { readers: [...proposals.readers] } : {}),
    },
    presented: signer.fingerprint,
  })
}

/**
 * May this push land, given who signed it and the list this name already holds?
 *
 * Pure over its three inputs, with no git, no store and no subprocess in reach:
 * the list arrives already resolved from the Index (`WalIndex.claim`), which is
 * what keeps ownership from depending on the Cache being materialized.
 *
 * `claimed` is **the list as it stood BEFORE this push**, and that is the whole
 * of the grant rule: a push may move the list and a branch together, and the
 * list it installs applies from the following push. The founding push needs no
 * exception written for it, because an unclaimed name refuses nothing.
 *
 * **Asked twice, of two readings of the Index.** `pre-receive` asks it before
 * the pack uploads, which is where a refusal is free — nothing has been written
 * and no Orphan is left behind. The compare-and-swap that publishes asks it
 * again, against the Index it is committing onto, which is where the answer is
 * TRUE: a name that was free when the push was judged can be claimed while its
 * pack uploads, and under append-only that write would be permanent. Being pure
 * over its three inputs is what lets it be asked in both places without either
 * caller knowing anything about the other. See `publishPush` in `src/push.ts`.
 *
 * **The Index is what enforces, and the ref is what is authoritative** — the
 * gap ADR-0012 leaves to this slice, answered rather than hidden. The derived
 * copy is maintained only while the flag is on, so a list pushed before it was
 * turned on, or a list ref moved while it was off, leaves the two disagreeing:
 * a name the ref says is claimed refuses nothing until its list is pushed
 * again, and a name whose list moved while the flag was off is judged by the
 * one the Index still holds. Neither is re-derived from the other, because
 * re-deriving means reading a git object out of the Cache — and the Cache is
 * disposable, which would make ownership depend on a node having materialized
 * it. The rule for an operator is the short one: turn the flag on before anyone
 * writes a list, and leave it on.
 *
 * **Proposals are the one widening** (docs/adr/0018), and they narrow nothing:
 * a push whose refs are ALL under `refs/walgit/proposals/` is let through when
 * its Signer may READ this repository — see `mayPropose` above. It is asked
 * after the list has already refused, so a listed key's push is unaffected, and
 * it is off entirely unless the deployment sets the flag.
 *
 * An unclaimed name is `null`. An empty array is read as unclaimed too, and the
 * asymmetry with `checkSignerList` — which refuses writing one — is the point:
 * a list naming nobody cannot be written, so reaching one here means the Index
 * disagrees with what this code can produce, and the two readings of that are
 * "the name is open, as it was before anyone claimed it" and "the name is
 * bricked, for everyone, forever". Only one of those has a way back.
 *
 * **On a server that admits keys** (`pushed.letIn`, docs/adr/0032) who was let
 * in comes first. The admin token is not judged by the list; a one-repository
 * token is judged only where it writes the list; and a key is held to more than
 * the list (`checkKeyPush`).
 */
export function checkSignerAllowed(
  repoId: string,
  signer: PushSigner,
  claimed: readonly string[] | null,
  changes: readonly RefChange[],
  stage: GateStage = 'pre-receive',
  proposals: ProposalGate = { enabled: false, privateRepos: false, readers: null },
  pushed: Pushed = { letIn: null },
): SignerGateVerdict {
  const { letIn } = pushed
  if (letIn?.kind === 'admin') return { ok: true }
  if (letIn?.kind === 'key') {
    return checkKeyPush(repoId, letIn.fingerprint, signer, claimed, changes, stage, proposals, pushed)
  }
  if (letIn?.kind === 'token' && !changes.some((c) => c.ref === SIGNERS_REF)) return { ok: true }
  if (claimed === null || claimed.length === 0) return { ok: true }
  if (signer.kind === 'signed' && claimed.includes(signer.fingerprint)) return { ok: true }
  const kind = signer.kind === 'signed' ? 'not-listed' : signer.kind
  if (letIn?.kind === 'token') {
    return { ok: false, kind, message: tokenListMessage(repoId, signer, changes, stage) }
  }
  if (mayPropose(signer, claimed, changes, proposals)) return { ok: true }
  return {
    ok: false,
    kind,
    message: heldMessage(
      repoId,
      signer,
      changes,
      stage,
      proposalsOpenTo(signer, claimed, proposals),
    ),
  }
}

/**
 * A push by an admitted key (docs/adr/0032). It is signed by the key it came in
 * with. Then: a repository whose list names it takes the push; a reader pushes
 * Proposals only; a repository without a list is closed; and a free name is
 * made by a push that also writes a list naming the key.
 *
 * No refusal here says who can read the repository: on such a server, not
 * anyone.
 */
function checkKeyPush(
  repoId: string,
  key: string,
  signer: PushSigner,
  claimed: readonly string[] | null,
  changes: readonly RefChange[],
  stage: GateStage,
  proposals: ProposalGate,
  { taken = true, listWritten = null }: Pushed,
): SignerGateVerdict {
  const held = claimed !== null && claimed.length > 0
  const free = !held && !taken
  const refused = (kind: GateRefusal, why: string[]): SignerGateVerdict => ({
    ok: false,
    kind,
    message: keyedMessage(`walgit: refused — ${why[0]}`, why.slice(1), changes, stage),
  })
  const signing = [
    'A push with a key is signed by that same key:',
    '',
    '    git -c gpg.format=ssh -c user.signingkey=<key> push --signed=yes <remote> <ref>',
    ...(free ? ['', ...howToClaim(repoId)] : []),
  ]
  if (signer.kind === 'unsigned') {
    return refused('unsigned', [`this push is not signed. You came in with ${key}.`, '', ...signing])
  }
  if (signer.kind === 'unverified') {
    return refused('unverified', [
      'walgit could not verify the signature on this push (a stale nonce, or a',
      `signature it could not check). Push again. You came in with ${key}.`,
      '',
      ...signing,
    ])
  }
  if (signer.fingerprint !== key) {
    return refused('other-key', [
      `this push is signed by another key, ${signer.fingerprint}.`,
      `You came in with ${key}.`,
      '',
      ...signing,
    ])
  }
  if (held) {
    if (claimed.includes(key)) return { ok: true }
    const proposal = changes.length > 0 && changes.every((c) => isProposalRef(c.ref))
    if (proposal && proposals.enabled && proposals.readers?.includes(key)) return { ok: true }
    return refused('not-listed', [
      `${repoId}'s Signer List does not name your key, ${key}.`,
      '',
      ...(proposals.enabled && proposals.readers?.includes(key)
        ? [
            'It may read this repository, so it pushes Proposals and nothing else:',
            '',
            `    git push --signed=yes <remote> HEAD:${PROPOSALS_PREFIX}<branch>/<your-id>`,
          ]
        : ['A key pushes to a repository whose Signer List names it.']),
    ])
  }
  if (taken) {
    return refused('closed', [
      `${repoId} is a repository with no Signer List, so no key pushes to it.`,
      '',
      'Push to a name nobody has, or ask for your key to be put on its list.',
    ])
  }
  if (listWritten?.includes(key)) return { ok: true }
  return refused('unclaimed', [
    listWritten
      ? `the Signer List in this push does not name your key, ${key}.`
      : `nobody has ${repoId}, and this push does not claim it.`,
    '',
    ...howToClaim(repoId),
  ])
}

/** The commands that make a free name a key's own, in one clone. */
function howToClaim(repoId: string): string[] {
  return [
    `A key makes ${repoId} by one signed push of a branch and a Signer List naming it:`,
    '',
    "    blob=$(ssh-keygen -lf <key> | awk '{print $2}' | git hash-object -w --stdin)",
    "    tree=$(printf '100644 blob %s\\tsigners\\n' \"$blob\" | git mktree)",
    '    list=$(git commit-tree "$tree" -m claim)',
    // One line, long as it is: git pads each `remote:` line with spaces, so a
    // command continued with a backslash does not survive being copied.
    `    git -c gpg.format=ssh -c user.signingkey=<key> push --atomic --signed=yes <remote> HEAD:refs/heads/main "$list":${SIGNERS_REF}`,
  ]
}

/** A one-repository token changes the list only as a signer would. */
function tokenListMessage(
  repoId: string,
  signer: PushSigner,
  changes: readonly RefChange[],
  stage: GateStage,
): string {
  const why =
    signer.kind === 'signed'
      ? `it is signed by ${signer.fingerprint}, which the list does not name.`
      : signer.kind === 'unsigned'
        ? 'it is not signed.'
        : 'walgit could not verify its signature.'
  return keyedMessage(
    `walgit: refused — this push changes ${repoId}'s Signer List, and ${why}`,
    [
      'With this token the list is changed only by a push signed by a key it names,',
      'and the admin token changes it unsigned. Branches and tags need no signature:',
      'push them without the list.',
    ],
    changes,
    stage,
  )
}

/** The shape of a refusal on a server that admits keys. */
function keyedMessage(
  first: string,
  rest: readonly string[],
  changes: readonly RefChange[],
  stage: GateStage,
): string {
  const refs = describeRefs(changes)
  return [
    first,
    ...rest,
    '',
    ...(refs === null ? [] : [`This push would have written ${refs}.`]),
    ...(stage === 'publish'
      ? [
          'The repository changed while the objects were uploading. Nothing named above',
          'was written; a ref an earlier part of this push already published stays.',
        ]
      : ['Nothing was uploaded; the repository is unchanged.']),
  ].join('\n')
}

/**
 * The message a stranger reads, and the only place most agents will ever learn
 * that Signer Lists exist.
 *
 * Ownership's failure lands on our server, in our words, at the moment it is
 * relevant — which is why the terse front door does not have to carry it
 * (docs/adr/0012). So this says three things and an agent can act on each: the
 * name is held, here is a free one to use instead, and here is how to be added
 * to this one.
 *
 * `canPropose` decides whether the third of those is something the READER can
 * do or only something somebody else can. Where Proposals are open to this key
 * (docs/adr/0018), the remedy leads with proposing the Signer List — the one
 * remedy a stranger can act on alone — and keeps the grant recipe under it,
 * because the grant is still what lands. Where they are not, the line is left
 * out entirely: a door that 404s is worse than the terse remedy it replaces.
 */
function heldMessage(
  repoId: string,
  signer: PushSigner,
  changes: readonly RefChange[],
  stage: GateStage,
  canPropose: boolean,
): string {
  const why =
    signer.kind === 'signed'
      ? [
          `Your push is signed by ${signer.fingerprint}, and ${repoId}'s Signer List does`,
          'not name that key.',
        ]
      : signer.kind === 'unsigned'
        ? signer.signable
          ? [
              'Your push carries no signature, so walgit cannot tell whose it is. A name',
              'that holds a Signer List takes signed pushes only:',
              '',
              '    git push --signed=yes origin HEAD:refs/heads/<branch>',
            ]
          : [
              'Your push carries no signature, and this host is not advertising signed',
              'pushes at all — so no push can satisfy this name, including the one that',
              'claimed it. That is a misconfiguration here, not something you can fix:',
              'whoever runs this host has set WALGIT_SIGNER_LISTS without setting',
              'WALGIT_PUSH_CERT_SEED. Push to a free name, and tell them.',
            ]
        : [
            'Your push carries a certificate walgit could not verify — a stale nonce, or a',
            'signature it could not check. A claimed name does not fall back to an',
            'anonymous push, so re-run the same `git push --signed=yes` to get a fresh',
            'nonce; if it keeps failing, `ssh-keygen -Y check-novalidate` is what walgit',
            'runs.',
          ]
  // Why a refusal arrived at the END of a push that was allowed to start. The
  // pusher's own git told them nothing was wrong for as long as the upload
  // took, and an agent handed the ordinary refusal after that would go looking
  // for what it did differently this time. Nothing: the list moved.
  //
  // "moved" and not "was claimed", because both ways of moving reach this: a
  // free name claimed mid-push, and a list that dropped this key mid-push. An
  // agent told it was squatted when it was in fact revoked goes looking for a
  // stranger instead of asking to be re-listed.
  const late =
    stage === 'publish'
      ? [
          `${repoId}'s Signer List moved while this push's objects were uploading, so the`,
          'refusal arrives at the end of the push rather than at the start. The list that',
          'judges it is the one standing now.',
          '',
        ]
      : []
  const refs = describeRefs(changes)
  return [
    `walgit: refused — ${repoId} is held by a Signer List.`,
    '',
    ...late,
    ...(refs === null ? [] : [`This push would have written ${refs}.`]),
    ...why,
    '',
    `${repoId} names the keys that may push to it on ${SIGNERS_REF} — anyone can`,
    'read it, and reads are not gated. Any name nobody has claimed is still free.',
    '',
    'What you can do instead:',
    `  - push to a free name:  git remote set-url origin <same-host>/${suggestName(repoId)}.git`,
    ...(canPropose
      ? [
          "  - or ask to be added, yourself: propose this name's Signer List — commit",
          `    ${SIGNERS_REF}'s \`signers\` file with the line \`ssh-keygen -lf <your-key>\``,
          '    prints added, and push it as a Proposal:',
          '',
          `        git push --signed=yes origin HEAD:${PROPOSALS_PREFIX}${SIGNERS_TARGET}/<your-id>`,
          '',
          '    That moves nothing: it is held until a listed key merges it.',
        ]
      : []),
    `  - or be added to this one: a listed key pushes a commit on ${SIGNERS_REF}`,
    '    whose `signers` file gains the line `ssh-keygen -lf <your-key>` prints.',
    '    A grant governs the NEXT push, so retry once theirs has landed.',
    '',
    // The publish wording is careful about two things the `pre-receive` one can
    // state flatly. The pack DID upload, so "nothing was uploaded" would be a
    // lie; and git updates refs one at a time unless the client asked for
    // `--atomic`, so an earlier part of this same push may already have
    // published — "the repository is unchanged" would be a lie too.
    ...(stage === 'publish'
      ? [
          'Nothing named above was written. git updates refs one at a time unless the',
          'client asked for --atomic, so any ref an earlier part of this push already',
          'published stays; objects nothing ends up referencing are collected.',
        ]
      : ['Nothing was uploaded; the repository is unchanged.']),
  ].join('\n')
}

/**
 * The refs this push would have written, named rather than counted: an agent
 * pushing several branches at once needs to know the refusal took all of them.
 * Truncated past three, because past three the list stops being read.
 *
 * `null` for a push naming none, which git does not send and which the sentence
 * is therefore left out of entirely — "this push would have written nothing" is
 * a line that can only confuse whoever manages to read it.
 */
function describeRefs(changes: readonly RefChange[]): string | null {
  const refs = changes.map((c) => c.ref)
  if (refs.length === 0) return null
  if (refs.length <= 3) return refs.join(', ')
  return `${refs.slice(0, 3).join(', ')} and ${refs.length - 3} more`
}
