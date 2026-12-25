/**
 * The scenarios from the walgit design, as executable specs.
 *
 * They are numbered and worded to match the design so a reader can hold the
 * document and this file side by side. Each one returns the observations it
 * made, and the runner prints them — a scenario that passes silently is a
 * scenario nobody can tell was weakened, and several of these could be
 * weakened into tautologies without changing a single assertion.
 *
 * See docs/adr/0007-walgit-object-storage-holds-the-log.md
 * for why the first seven are the ones that matter; scenario 8 is
 * the ref-event stream of docs/adr/0009, and scenario 9 the push provenance of
 * docs/adr/0011.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { compact } from '../src/compact'
import { collectGarbage } from '../src/gc'
import { materialize } from '../src/materialize'
import { resolveRepo } from '../src/repo'
import { loadIndex, type Provenance, type WalIndex } from '../shared/wal-index'
import { fingerprintIn } from '../shared/provenance'
import {
  BROWSE_PATH,
  CHALLENGE_PATH,
  PROVENANCE_PATH,
  REJECT_HEADER,
  SERVED_HEADER,
  SIGNERS_REF,
  wantsBrowse,
} from '../shared/protocol'
import { browseResponse, type BrowseTreeAnswer } from '../shared/browse'
import { capabilitiesFrom } from '../shared/capabilities'
import { LATENCY_BASELINE, type LatencyCeiling } from './latency-baseline'
import {
  EventsEndpoint,
  TOKEN,
  clone,
  commit,
  credentialHelper,
  git,
  gitOk,
  sleep,
  type Run,
  type WalgitNode,
} from './harness'

export interface Scenario {
  n: number
  name: string
  run(run: Run, opts: ScenarioOptions): Promise<string[]>
  /**
   * Why this scenario cannot run here, or `null` when it can.
   *
   * One scenario needs a client that is not in this package — the credential
   * helper `@zabaca/agentgit` ships — and a scaffolded copy of walgit has no
   * reason to have it. A skip is a NARROWING, so the runner prints it and
   * exits the same way `--only` does: the suite's own rule is that coverage
   * this run did not have must never read as a clean sweep.
   */
  skip?(): string | null
}

export interface ScenarioOptions {
  /** Halve the expensive scenarios. The runner discloses when this is on. */
  quick: boolean
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

/** `git log --all` plus every ref, the two halves of "the same history". */
async function history(gitDir: string): Promise<{ refs: string; log: string }> {
  const refs = await gitOk(gitDir, '--git-dir', gitDir, 'show-ref')
  const log = await gitOk(gitDir, '--git-dir', gitDir, 'log', '--all', '--format=%H')
  return {
    refs: refs.trim().split('\n').sort().join('\n'),
    log: log.trim().split('\n').sort().join('\n'),
  }
}

/** Rebuild `repoId` from `index` into a directory nothing has ever touched. */
async function coldRestore(run: Run, repoId: string, index: WalIndex, tag: string) {
  const reposDir = run.dir(`cold-${tag}`)
  const repo = resolveRepo(reposDir, repoId)
  const result = await materialize(run.store, repo, index)
  return { dir: repo.dir, stats: result.stats }
}

// ── 1. Durability ───────────────────────────────────────────────────────────

const durability: Scenario = {
  n: 1,
  name: 'Durability — push, kill -9 the node after ACK, materialize on a fresh node',
  async run(run) {
    const repoId = run.repoId('durability')
    const a = await run.node('a')
    const work = await clone(run, a, repoId, 'work')
    const oid = await commit(work, 'durable\n')

    const pushed = await git(work, 'push', 'origin', 'HEAD:refs/heads/main')
    assert(pushed.status === 0, `push was not acknowledged:\n${pushed.out}`)

    // No grace, no drain, no chance to flush anything: the acknowledgement had
    // to have been earned before it was given, or it was never true.
    a.kill()

    const b = await run.node('b')
    const restored = await clone(run, b, repoId, 'restored')
    const seen = (await gitOk(restored, 'rev-parse', 'HEAD')).trim()
    assert(seen === oid, `fresh node served ${seen}, expected ${oid}`)

    const { index } = await loadIndex(run.store, repoId)
    assert(index.refs['refs/heads/main'] === oid, 'the log does not name the pushed commit')

    const replayed = (await coldRestore(run, repoId, index, 'd')).stats.fetched
    return [
      `commit ${oid.slice(0, 8)} acknowledged, node SIGKILLed, served by a node with an empty disk`,
      `restore replayed ${replayed} WAL ${replayed === 1 ? 'entry' : 'entries'}`,
    ]
  },
}

// ── 2. No phantom ACKs ──────────────────────────────────────────────────────

/**
 * The kill points, enumerated rather than exhaustive — and enumerated HERE, in
 * one list, so that adding a step to the push path without adding it to this
 * list is a visible omission rather than a silent gap in coverage.
 *
 * `after-upload` / `before-cas` / `after-cas` are named points in
 * `src/hook-main.ts`; the process genuinely exits at them. `group-kill` is not
 * a named point at all — it is `SIGKILL` to the node's process group at an
 * arbitrary moment during a push, which lands wherever it lands. It is in the
 * list because an enumerated set can only ever prove the points someone
 * thought of, and this one is the check on that.
 */
const KILL_POINTS = ['after-upload', 'before-cas', 'after-cas', 'group-kill'] as const

const noPhantomAcks: Scenario = {
  n: 2,
  name: 'No phantom ACKs — at every kill point, a success means the commit is durable',
  async run(run) {
    const notes: string[] = []

    for (const point of KILL_POINTS) {
      const repoId = run.repoId(`phantom-${point}`)
      const node = await run.node(
        `phantom-${point}`,
        point === 'group-kill' ? {} : { WALGIT_FAULT: point },
      )
      const work = await clone(run, node, repoId, 'work')
      const oid = await commit(work, `${point}\n`)

      let pushed
      if (point === 'group-kill') {
        const pushing = git(work, 'push', 'origin', 'HEAD:refs/heads/main')
        // Long enough for the pack to be in flight and the hooks to be
        // running; short enough that the push is not already finished.
        await sleep(120)
        node.kill()
        pushed = await pushing
      } else {
        pushed = await git(work, 'push', 'origin', 'HEAD:refs/heads/main')
        node.kill()
      }

      const { index } = await loadIndex(run.store, repoId)
      const durable = index.refs['refs/heads/main'] === oid

      // The invariant, stated as the design states it: the forbidden outcome
      // is a client told "yes" over a log that does not have the commit.
      assert(
        !(pushed.status === 0 && !durable),
        `PHANTOM ACK at ${point}: git push exited 0 but the WAL does not name ${oid}`,
      )
      notes.push(
        `${point}: client ${pushed.status === 0 ? 'ACKed' : `rejected (${pushed.status})`}, ` +
          `WAL ${durable ? 'has' : 'does not have'} the commit — invariant holds`,
      )
    }

    notes.push(`kill points are an enumerated list of ${KILL_POINTS.length}, not exhaustive`)
    return notes
  },
}

// ── 3. Linearizability ──────────────────────────────────────────────────────

const linearizability: Scenario = {
  n: 3,
  name: 'Linearizability — two nodes push the same ref at once; exactly one wins',
  async run(run) {
    const repoId = run.repoId('linearizable')
    const a = await run.node('a')
    const b = await run.node('b')

    const seed = await clone(run, a, repoId, 'seed')
    await commit(seed, 'seed\n')
    assert(
      (await git(seed, 'push', 'origin', 'HEAD:refs/heads/main')).status === 0,
      'the seed push failed',
    )

    // Two clones from two DIFFERENT nodes: the race is then resolved by the
    // store's compare-and-swap, not by two hooks sharing one machine's lock.
    const left = await clone(run, a, repoId, 'left')
    const right = await clone(run, b, repoId, 'right')
    const leftOid = await commit(left, 'left\n')
    const rightOid = await commit(right, 'right\n')

    const [pushLeft, pushRight] = await Promise.all([
      git(left, 'push', 'origin', 'HEAD:refs/heads/main'),
      git(right, 'push', 'origin', 'HEAD:refs/heads/main'),
    ])

    const winners = [pushLeft, pushRight].filter((r) => r.status === 0)
    assert(
      winners.length === 1,
      `expected exactly one winner, got ${winners.length}\nleft:\n${pushLeft.out}\nright:\n${pushRight.out}`,
    )

    const loser = pushLeft.status === 0 ? pushRight : pushLeft
    const loserOid = pushLeft.status === 0 ? rightOid : leftOid

    // "Clean" is asserted as STATE, not as text. The rejection reaches the
    // client as a sideband disconnect rather than a per-ref message, because
    // the compare-and-swap is lost in `reference-transaction` and git does not
    // relay that hook's stderr to the pusher — so a text assertion here would
    // be asserting a limitation. What must be true is that the loser changed
    // nothing: it consumed no sequence number, its commit is not in the log,
    // and its own remote-tracking ref did not advance.
    assert(loser.status !== 0, 'the loser was not rejected')

    const { index } = await loadIndex(run.store, repoId)
    assert(
      index.refs['refs/heads/main'] !== loserOid,
      'the log named the loser — both pushes were published',
    )
    const seqs = index.entries.map((e) => e.seq)
    assert(
      seqs.every((s, i) => s === i + 1),
      `index seq is not contiguous: ${seqs.join(',')}`,
    )
    const head = index.refs['refs/heads/main']
    assert(
      head === (pushLeft.status === 0 ? leftOid : rightOid),
      'the log published a ref neither winner pushed',
    )

    const loserTracking = (
      await gitOk(loser === pushLeft ? left : right, 'rev-parse', 'refs/remotes/origin/main')
    ).trim()
    assert(loserTracking !== loserOid, "the loser's remote-tracking ref advanced anyway")

    return [
      `winner ${head!.slice(0, 8)}, loser ${loserOid.slice(0, 8)} rejected (exit ${loser.status}) ` +
        'and published nothing',
      `index seq contiguous: ${seqs.join(',')}`,
      'NOTE: the loser sees a sideband disconnect, not a per-ref rejection message — ' +
        'git does not relay reference-transaction stderr to the client',
    ]
  },
}

// ── 4. Cold restore fidelity ────────────────────────────────────────────────

const coldRestoreFidelity: Scenario = {
  n: 4,
  name: 'Cold restore fidelity — 100 pushes, 5 branches, 3 tags, matched against a reference clone',
  async run(run, opts) {
    const pushes = opts.quick ? 20 : 100
    const branches = ['main', 'feature-a', 'feature-b', 'release', 'wip']
    const repoId = run.repoId('fidelity')
    const a = await run.node('a')
    const work = await clone(run, a, repoId, 'work')

    // Establish main first — the other branches fork from it, which is what
    // makes the restored history a graph rather than five straight lines.
    await commit(work, 'base\n')
    await gitOk(work, 'push', '--quiet', 'origin', 'HEAD:refs/heads/main')

    // Each branch forks from main ONCE and then advances on its own. Re-forking
    // it every visit would rewind it, and the push would be refused as a
    // non-fast-forward — which would be the fixture failing, not walgit.
    const created = new Set(['main'])
    for (let i = 1; i < pushes; i += 1) {
      const branch = branches[i % branches.length]!
      if (created.has(branch)) await gitOk(work, 'checkout', '--quiet', branch)
      else {
        await gitOk(work, 'checkout', '--quiet', '-b', branch, 'main')
        created.add(branch)
      }
      await commit(work, `commit ${i} on ${branch}\n`)
      await gitOk(work, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`)
    }

    for (const [i, name] of ['v1', 'v2', 'v3'].entries()) {
      await gitOk(work, 'tag', '-f', name, `refs/remotes/origin/${branches[i]!}`)
    }
    await gitOk(work, 'push', '--quiet', '--force', 'origin', '--tags')

    // The reference is a bare clone taken from the WARM node, i.e. from git's
    // own view of the repository, never from the WAL.
    const referenceParent = run.dir('reference')
    const reference = path.join(referenceParent, 'reference.git')
    await gitOk(referenceParent, 'clone', '--quiet', '--bare', a.origin(repoId), reference)

    a.kill()
    const { index } = await loadIndex(run.store, repoId)
    const { dir: restored } = await coldRestore(run, repoId, index, 'fidelity')

    const ref = await history(reference)
    const got = await history(restored)
    assert(
      ref.refs === got.refs,
      `refs differ:\n--- reference\n${ref.refs}\n--- restored\n${got.refs}`,
    )
    assert(ref.log === got.log, 'git log --all differs between the reference clone and the restore')

    const fsck = await git(restored, '--git-dir', restored, 'fsck', '--no-progress')
    assert(fsck.status === 0, `git fsck failed on the restored repo:\n${fsck.out}`)

    const refCount = ref.refs.split('\n').length
    const logCount = ref.log.split('\n').length
    return [
      `${pushes} pushes across ${branches.length} branches and 3 tags`,
      `${refCount} refs and ${logCount} commits identical to the reference clone; git fsck clean`,
      opts.quick ? `QUICK MODE: ${pushes} pushes instead of the design's 100` : '',
    ].filter(Boolean)
  },
}

// ── 5. Compaction safety ────────────────────────────────────────────────────

const compactionSafety: Scenario = {
  n: 5,
  name: 'Compaction safety — restores from before, during and after a compaction agree',
  async run(run, opts) {
    const pushes = opts.quick ? 6 : 15
    const repoId = run.repoId('compaction')
    const a = await run.node('a')
    const work = await clone(run, a, repoId, 'work')
    for (let i = 0; i < pushes; i += 1) {
      await commit(work, `commit ${i}\n`)
      await gitOk(work, 'push', '--quiet', 'origin', 'HEAD:refs/heads/main')
    }

    const before = (await loadIndex(run.store, repoId)).index
    const beforeRestore = await coldRestore(run, repoId, before, 'before')

    // "During" is a restore that read `index.json` a moment before the
    // compaction's compare-and-swap and is still downloading afterwards. It is
    // reproduced by holding the pre-compaction index and replaying it while
    // the compaction runs — which is exactly the window that makes tombstones
    // rather than deletions the only safe way to supersede an entry.
    const compacting = compact(run.store, resolveRepo(run.dir('compactor'), repoId), {
      force: true,
      graceMs: 60 * 60 * 1000,
    })
    const duringRestore = await coldRestore(run, repoId, before, 'during')
    const result = await compacting
    assert(result.status === 'compacted', `compaction did not run: ${result.status}`)

    const after = (await loadIndex(run.store, repoId)).index
    assert(after.compaction_frontier > 0, 'compaction did not advance the frontier')
    const afterRestore = await coldRestore(run, repoId, after, 'after')

    const [h1, h2, h3] = await Promise.all([
      history(beforeRestore.dir),
      history(duringRestore.dir),
      history(afterRestore.dir),
    ])
    assert(h1.log === h2.log, 'a restore started before the compaction saw different history')
    assert(h1.log === h3.log, 'a restore after the compaction saw different history')
    assert(h1.refs === h3.refs, 'refs differ across the compaction')

    return [
      `${pushes} pushes compacted to frontier ${after.compaction_frontier}`,
      `restore replays ${beforeRestore.stats.fetched} entries before, ${afterRestore.stats.fetched} after`,
      'before / during / after produce identical history',
      opts.quick ? `QUICK MODE: ${pushes} pushes instead of 15` : '',
    ].filter(Boolean)
  },
}

// ── 6. Idle round-trip ──────────────────────────────────────────────────────

const idleRoundTrip: Scenario = {
  n: 6,
  name: 'Idle round-trip — push, GC, fetch, push again, with nothing lost',
  async run(run) {
    const repoId = run.repoId('idle')
    const a = await run.node('a')
    const work = await clone(run, a, repoId, 'work')
    const first = await commit(work, 'first\n')
    await gitOk(work, 'push', '--quiet', 'origin', 'HEAD:refs/heads/main')

    // The machine going away is the normal case for this app, not a fault:
    // `min_machines_running = 0` means every idle period ends in exactly this.
    a.kill()

    // GC with no grace at all — the harshest possible collection, deleting
    // everything it is ever entitled to delete. Anything it takes that a
    // restore still needs shows up as a failure two lines below.
    const gc = await collectGarbage(run.store, repoId, { graceMs: 0 })

    const b = await run.node('b')
    const fetched = await clone(run, b, repoId, 'fetched')
    assert(
      (await gitOk(fetched, 'rev-parse', 'HEAD')).trim() === first,
      'the fetch after GC did not return the pushed commit',
    )

    const second = await commit(fetched, 'second\n')
    assert(
      (await git(fetched, 'push', 'origin', 'HEAD:refs/heads/main')).status === 0,
      'the push after an idle round-trip was rejected',
    )
    b.kill()

    const c = await run.node('c')
    const final = await clone(run, c, repoId, 'final')
    assert((await gitOk(final, 'rev-parse', 'HEAD')).trim() === second, 'the second push was lost')
    const log = await gitOk(final, 'log', '--format=%H')
    assert(log.includes(first), 'the first commit did not survive the round-trip')

    return [
      `gc collected ${gc.collected.length} superseded and ${gc.orphansCollected.length} orphaned objects`,
      'both commits present after two machine deaths and a zero-grace collection',
    ]
  },
}

// ── 7. Restore latency ──────────────────────────────────────────────────────

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((x, y) => x - y)
  return sorted[Math.min(Math.max(Math.ceil((p / 100) * sorted.length) - 1, 0), sorted.length - 1)]!
}

const restoreLatency: Scenario = {
  n: 7,
  name: 'Restore latency — p50/p99 cold materialize, gated against a committed baseline',
  async run(run, opts) {
    const ceilings = loadCeilings()
    const sizes = opts.quick ? [1, 10] : [1, 10, 50]
    const runs = opts.quick ? 5 : 11
    const notes: string[] = [
      'measures WAL replay ONLY — container cold start (median 1.77s, Containers spike) is excluded, ' +
        'because blending the two makes a regression unattributable',
    ]
    const breaches: string[] = []

    for (const size of sizes) {
      const repoId = run.repoId(`latency-${size}`)
      const node = await run.node(`lat-${size}`)
      const work = await clone(run, node, repoId, `w${size}`)
      for (let i = 0; i < size; i += 1) {
        await commit(work, `commit ${i}\n${'x'.repeat(512)}\n`)
        await gitOk(work, 'push', '--quiet', 'origin', 'HEAD:refs/heads/main')
      }

      const raw = (await loadIndex(run.store, repoId)).index
      const rawSamples = await sample(run, repoId, raw, `raw${size}`, runs)

      const result = await compact(run.store, resolveRepo(run.dir(`c${size}`), repoId), {
        force: true,
        graceMs: 60 * 60 * 1000,
      })
      assert(result.status === 'compacted', `compaction for size ${size}: ${result.status}`)
      const compacted = (await loadIndex(run.store, repoId)).index
      const compactedSamples = await sample(run, repoId, compacted, `c${size}`, runs)
      node.kill()

      const ceiling = ceilings[String(size)]
      const report = (label: string, s: Awaited<ReturnType<typeof sample>>) =>
        `entries=${size} ${label}: total p50=${s.totalP50}ms p99=${s.totalP99}ms ` +
        `(fetch p50=${s.fetchP50}ms, init+refs p50=${s.overheadP50}ms)`
      notes.push(report('raw', rawSamples), report('compacted', compactedSamples))

      if (!ceiling) {
        // Never silently. An unbaselined size is coverage the suite does not
        // have, and saying so is the difference between a gap and a lie.
        notes.push(`entries=${size}: NO BASELINE — measured but not gated`)
        continue
      }
      // The compacted number is the one that must stay flat: a restore replays
      // one entry however many pushes the repository has taken, so growth here
      // is a real regression rather than a bigger repository.
      if (compactedSamples.totalP50 > ceiling.p50) {
        breaches.push(
          `entries=${size} compacted p50 ${compactedSamples.totalP50}ms > ${ceiling.p50}ms`,
        )
      }
      if (compactedSamples.totalP99 > ceiling.p99) {
        breaches.push(
          `entries=${size} compacted p99 ${compactedSamples.totalP99}ms > ${ceiling.p99}ms`,
        )
      }
    }

    if (opts.quick) notes.push(`QUICK MODE: sizes ${sizes.join(',')} × ${runs} runs`)

    assert(
      breaches.length === 0,
      `restore latency regressed against ${baselinePath() ?? 'the committed baseline'}:\n  ` +
        breaches.join('\n  ') +
        '\n\nThis is a control loop, not a broken build: the knob is ' +
        'WALGIT_COMPACTION_THRESHOLD, not this code. If the new numbers are ' +
        'legitimately the cost of a faster runner or a real bucket, re-baseline ' +
        'deliberately in e2e/latency-baseline.ts rather than raising them by reflex.',
    )
    return notes
  },
}

async function sample(run: Run, repoId: string, index: WalIndex, tag: string, runs: number) {
  const totals: number[] = []
  const fetches: number[] = []
  const overheads: number[] = []
  for (let i = 0; i < runs; i += 1) {
    // A fresh directory every run: a warm disk would measure a `readdir`,
    // which is not the operation anyone is waiting on.
    const { dir, stats } = await coldRestore(run, repoId, index, `${tag}-${i}`)
    totals.push(stats.totalMs)
    fetches.push(stats.fetchMs)
    overheads.push(stats.initMs + stats.refsMs)
    fs.rmSync(dir, { recursive: true, force: true })
  }
  const round = (n: number) => Math.round(n)
  return {
    totalP50: round(percentile(totals, 50)),
    totalP99: round(percentile(totals, 99)),
    fetchP50: round(percentile(fetches, 50)),
    overheadP50: round(percentile(overheads, 50)),
  }
}

function baselinePath(): string | null {
  return process.env.WALGIT_E2E_LATENCY_BASELINE ?? null
}

/** The committed ceilings, or an operator-supplied file for a different machine. */
function loadCeilings(): Record<string, LatencyCeiling> {
  const override = baselinePath()
  if (!override) return LATENCY_BASELINE
  return JSON.parse(fs.readFileSync(override, 'utf8')) as Record<string, LatencyCeiling>
}

// ── 8. Ref events ───────────────────────────────────────────────────────────

/**
 * How long a push that must announce NOTHING is given to prove it.
 *
 * A negative is only as strong as the wait behind it: assert immediately and
 * the scenario passes because the announcement had not arrived yet. This is an
 * announcement over loopback from a hook that has already exited, so a second
 * is orders of magnitude more than it needs.
 */
const SILENCE_WINDOW_MS = 1_000

const refEvents: Scenario = {
  n: 8,
  name: 'Ref events — a subscriber sees a real push, and never sees one that lost',
  async run(run) {
    const repoId = run.repoId('events')
    const endpoint = new EventsEndpoint()
    await endpoint.start()
    try {
      // Both nodes announce to the same endpoint, which is what makes the
      // third check possible: the loser of a compare-and-swap has somewhere to
      // announce to, and still announces nothing.
      const eventsEnv = {
        WALGIT_EVENTS_URL: endpoint.url,
        WALGIT_EVENTS_TOKEN: endpoint.token,
      }
      const a = await run.node('events-a', eventsEnv)
      const b = await run.node('events-b', eventsEnv)
      endpoint.refsFrom(a)

      const work = await clone(run, a, repoId, 'work')
      const seed = await commit(work, 'seed\n')
      assert(
        (await git(work, 'push', 'origin', 'HEAD:refs/heads/main')).status === 0,
        'the seed push failed',
      )

      // Subscribed AFTER the seed push, so the handshake has something to be
      // right about: a subscriber that connects to a repository already in
      // motion must be told where it stands before any event fires.
      const subscriber = await endpoint.subscribe([{ repo: repoId }])
      const handshakeMain = subscriber.handshake?.refs.find((r) => r.ref === 'refs/heads/main')
      assert(
        handshakeMain?.sha === seed,
        `handshake said ${handshakeMain?.sha ?? 'nothing'} for main, expected ${seed}`,
      )

      // 1. A real push, over a real socket.
      const pushed = await commit(work, 'pushed\n')
      assert(
        (await git(work, 'push', 'origin', 'HEAD:refs/heads/main')).status === 0,
        'the push under observation failed',
      )
      const advanced = await subscriber.next((e) => e.ref === 'refs/heads/main' && e.sha === pushed)

      // 2. A ref-only push. `git push` sends no pack at all here — the objects
      // are already on the server — so a hook path that only fires when
      // something was uploaded would pass every other check and fail this one.
      const beforeRelease = subscriber.events.length
      assert(
        (await git(work, 'push', 'origin', 'refs/heads/main:refs/heads/release')).status === 0,
        'the ref-only push failed',
      )
      const release = await subscriber.next(
        (e) => e.ref === 'refs/heads/release' && e.sha === pushed,
      )
      assert(
        subscriber.events.length > beforeRelease,
        'the ref-only push arrived as no new message',
      )

      // 3. The loser announces nothing. Two clones from two different nodes,
      // as in scenario 3, so the race is resolved by the store's
      // compare-and-swap rather than by one machine's lock — and the push that
      // loses it never reaches `post-receive`, which is the ordering the
      // announcement's correctness rests on (src/announce.ts).
      const left = await clone(run, a, repoId, 'left')
      const right = await clone(run, b, repoId, 'right')
      const leftOid = await commit(left, 'left\n')
      const rightOid = await commit(right, 'right\n')
      const [pushLeft, pushRight] = await Promise.all([
        git(left, 'push', 'origin', 'HEAD:refs/heads/main'),
        git(right, 'push', 'origin', 'HEAD:refs/heads/main'),
      ])
      const winners = [pushLeft, pushRight].filter((r) => r.status === 0)
      assert(
        winners.length === 1,
        `expected exactly one winner, got ${winners.length}\nleft:\n${pushLeft.out}\nright:\n${pushRight.out}`,
      )
      const winnerOid = pushLeft.status === 0 ? leftOid : rightOid
      const loserOid = pushLeft.status === 0 ? rightOid : leftOid

      await subscriber.next((e) => e.ref === 'refs/heads/main' && e.sha === winnerOid)
      await sleep(SILENCE_WINDOW_MS)
      // Asserted against what the endpoint was TOLD, not against what the
      // socket received: an announcement the fan-out happened to drop would
      // otherwise read as a push that never announced.
      assert(
        !endpoint.announced.some((e) => e.sha === loserOid),
        `the loser ${loserOid.slice(0, 8)} was announced`,
      )
      assert(
        !subscriber.events.some((e) => e.sha === loserOid),
        `the loser ${loserOid.slice(0, 8)} reached the subscriber`,
      )

      const { index } = await loadIndex(run.store, repoId)
      assert(
        index.refs['refs/heads/main'] === winnerOid,
        'the log does not name the push the subscriber was told about',
      )

      return [
        `handshake reported main at ${seed.slice(0, 8)} from the Index before any event`,
        `push ${pushed.slice(0, 8)} reached the subscriber as ${advanced.ref} over a real socket`,
        `ref-only push (no pack) reached it as ${release.ref} at ${release.sha?.slice(0, 8)}`,
        `the compare-and-swap loser ${loserOid.slice(0, 8)} announced nothing in ` +
          `${SILENCE_WINDOW_MS}ms; the winner ${winnerOid.slice(0, 8)} arrived`,
        'NOTE: the sockets are held by a Bun server, not a Durable Object — the ' +
          'decisions are shared/events.ts and shared/outbox.ts either way',
      ]
    } finally {
      endpoint.stop()
    }
  },
}

// ── 9. Push provenance ──────────────────────────────────────────────────────

/**
 * The one place the provenance chain is checked without a double anywhere in
 * it (docs/adr/0011).
 *
 * Every seam below is stubbed somewhere in the unit suite, and each stub is
 * reasonable on its own — but the design was nearly built on git's own
 * verification verdict, which reports `GIT_PUSH_CERT_STATUS=N` and no signer at
 * all for an SSH signature. A fake verifier would have reported success against
 * that mistake for as long as anyone cared to look. So here the key is real and
 * generated by this scenario, the certificate is minted by `git push
 * --signed=yes` against a server that advertised the capability, the signature
 * is verified by the real `ssh-keygen`, and the answer is read back over HTTP
 * from the endpoint a client would use — then compared against `ssh-keygen -lf`
 * on the public half of the key, which is the only fingerprint in the run that
 * walgit had no hand in producing.
 */

/** The seed this scenario's node advertises nonces from. Local, and disposable. */
const CERT_NONCE_SEED = 'walgit-e2e-push-cert-seed'

/** `ssh-keygen`, run for its output. Never throws; the caller asserts. */
async function sshKeygen(...args: string[]): Promise<{ status: number; out: string }> {
  const child = Bun.spawn(['ssh-keygen', ...args], { stdout: 'pipe', stderr: 'pipe' })
  const [out, err, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { status, out: `${out}${err}` }
}

/**
 * How many objects the entries after `seqBefore` carry, straight out of the
 * pack header (`PACK`, version, object count — bytes 8..12, big-endian).
 *
 * Zero when nothing was transferred, which is the case a ref-only push has to
 * be checked against. Reading the header beats counting WAL entries because a
 * signed ref-only push uploads an empty pack where an unsigned one uploads
 * nothing, and both mean the same thing.
 */
async function packObjectCount(run: Run, index: WalIndex, seqBefore: number): Promise<number> {
  let objects = 0
  for (const entry of index.entries.filter((e) => e.seq > seqBefore)) {
    const stored = await run.store.get(entry.key)
    assert(stored !== null, `the log names ${entry.key}, which the store does not have`)
    const head = stored.body
    assert(new TextDecoder().decode(head.subarray(0, 4)) === 'PACK', `${entry.key} is not a pack`)
    objects += new DataView(head.buffer, head.byteOffset, head.byteLength).getUint32(8)
  }
  return objects
}

/** `{ 'refs/heads/main': { signer, ts } }`, read over HTTP as a client would. */
async function readProvenance(
  node: WalgitNode,
  repoId: string,
): Promise<Record<string, Provenance>> {
  const res = await fetch(
    `http://127.0.0.1:${node.port}${PROVENANCE_PATH}?repo=${encodeURIComponent(repoId)}`,
    { headers: { authorization: `Bearer ${TOKEN}` } },
  )
  assert(res.status === 200, `provenance read answered ${res.status}, expected 200`)
  const body = (await res.json()) as { repo: string; provenance: Record<string, Provenance> }
  assert(body.repo === repoId, `provenance read named ${body.repo}, expected ${repoId}`)
  return body.provenance
}

const pushProvenance: Scenario = {
  n: 9,
  name: 'Push provenance — a real signed push names its key, and an unsigned one names nobody',
  async run(run) {
    const repoId = run.repoId('provenance')
    // The seed IS the capability: with it set, `git-receive-pack` advertises
    // `push-cert`; without it the client's own git refuses `--signed=yes`
    // before a byte reaches the network. So a signed push that exits 0 below
    // is itself evidence the server offered the capability.
    const node = await run.node('provenance', { WALGIT_PUSH_CERT_SEED: CERT_NONCE_SEED })

    // Generated here, used here, and gone at the end — walgit has no key
    // registry (that is the point of `check-novalidate`), so nothing outside
    // this scenario ever needs to have heard of it.
    const keyDir = run.dir('signing-key')
    const keyPath = path.join(keyDir, 'id_ed25519')
    try {
      const generated = await sshKeygen(
        '-q',
        '-t',
        'ed25519',
        '-N',
        '',
        '-C',
        'walgit-e2e',
        '-f',
        keyPath,
      )
      assert(generated.status === 0, `ssh-keygen could not generate a key:\n${generated.out}`)

      // The expected answer, from the tool rather than from walgit. `-lf` on
      // the PUBLIC half: if the two disagree, the recorded Signer is not this
      // key, whatever else verified.
      const listed = await sshKeygen('-lf', `${keyPath}.pub`)
      assert(listed.status === 0, `ssh-keygen -lf failed:\n${listed.out}`)
      const expected = fingerprintIn(listed.out)
      assert(expected !== null, `ssh-keygen -lf named no fingerprint:\n${listed.out}`)

      const work = await clone(run, node, repoId, 'signer')
      // Local config only — the ambient `~/.gitconfig` is already stripped by
      // the harness, so this is the whole of what makes the client sign.
      await gitOk(work, 'config', 'gpg.format', 'ssh')
      await gitOk(work, 'config', 'user.signingkey', keyPath)

      // 1. A real signed push, minted and verified end to end.
      const signed = await commit(work, 'signed\n')
      const pushSigned = await git(work, 'push', '--signed=yes', 'origin', 'HEAD:refs/heads/main')
      assert(pushSigned.status === 0, `the signed push failed:\n${pushSigned.out}`)

      const afterSigned = await readProvenance(node, repoId)
      const main = afterSigned['refs/heads/main']
      assert(main !== undefined, 'the signed push recorded no Signer for refs/heads/main')
      assert(
        main.signer === expected,
        `recorded ${main.signer}, but ssh-keygen -lf says ${expected}`,
      )
      assert(
        !Number.isNaN(Date.parse(main.ts)),
        `the recorded timestamp ${main.ts} is not an instant`,
      )

      // 2. A signed push whose refs move without new objects: a second branch
      // pointed at the commit the server already has. The provenance path must
      // not be hung off the upload — everything above would pass if it were.
      const seqBefore = (await loadIndex(run.store, repoId)).index.seq
      const pushRefOnly = await git(
        work,
        'push',
        '--signed=yes',
        'origin',
        'refs/heads/main:refs/heads/release',
      )
      assert(pushRefOnly.status === 0, `the ref-only signed push failed:\n${pushRefOnly.out}`)

      const afterRefOnly = await loadIndex(run.store, repoId)
      assert(
        afterRefOnly.index.refs['refs/heads/release'] === signed,
        'the ref-only push did not move refs/heads/release',
      )
      // "No new objects" is asserted about the objects, not about whether a
      // pack arrived: a signed push sends an EMPTY pack where an unsigned one
      // sends none at all (scenario 8's ref-only push appends no WAL entry;
      // this one appends a 32-byte header-and-trailer). Both are the same
      // fact — nothing was transferred — so the check reads the pack's own
      // object count rather than counting WAL entries.
      const objectsPushed = await packObjectCount(run, afterRefOnly.index, seqBefore)
      assert(
        objectsPushed === 0,
        `the ref-only push transferred ${objectsPushed} object(s); it was not ref-only`,
      )

      const release = (await readProvenance(node, repoId))['refs/heads/release']
      assert(release !== undefined, 'the ref-only signed push recorded no Signer')
      assert(
        release.signer === expected,
        `the ref-only push recorded ${release.signer}, expected ${expected}`,
      )

      // 3. The negative, on the same repository and the same clone: an
      // ordinary push lands, and records nothing — neither a Signer of its
      // own, nor any change to the two already recorded.
      const unsigned = await commit(work, 'unsigned\n')
      const pushUnsigned = await git(work, 'push', 'origin', 'HEAD:refs/heads/plain')
      assert(pushUnsigned.status === 0, `the unsigned push failed:\n${pushUnsigned.out}`)

      const final = await readProvenance(node, repoId)
      const { index } = await loadIndex(run.store, repoId)
      assert(
        index.refs['refs/heads/plain'] === unsigned,
        'the unsigned push did not land — the negative below would be vacuous',
      )
      assert(
        final['refs/heads/plain'] === undefined,
        `the unsigned push recorded ${final['refs/heads/plain']?.signer}`,
      )
      assert(
        Object.keys(final).sort().join(',') === 'refs/heads/main,refs/heads/release',
        `provenance names ${Object.keys(final).sort().join(', ')} after the unsigned push`,
      )
      assert(
        final['refs/heads/main']?.ts === main.ts,
        'the unsigned push disturbed the Signer of a ref it never touched',
      )

      // Gone the moment it stops being needed, and observed to be gone rather
      // than assumed: a suite that leaves a private key in a scratch directory
      // has taught every reader that this is how one signs a push.
      fs.rmSync(keyDir, { recursive: true, force: true })
      assert(!fs.existsSync(keyPath), 'the signing key outlived the scenario')

      return [
        `signed push ${signed.slice(0, 8)} recorded ${expected}, which is ` +
          'ssh-keygen -lf on the public half of a key generated by this scenario',
        `the ref-only signed push recorded ${release.signer.slice(0, 14)}… for ` +
          'refs/heads/release, transferring 0 objects',
        `the unsigned push landed as ${unsigned.slice(0, 8)} on refs/heads/plain and ` +
          `recorded nothing; provenance still names exactly ${Object.keys(final).length} refs`,
        'read back over HTTP from ' +
          `${PROVENANCE_PATH}?repo=…, behind the same credential a clone needs`,
        'the ed25519 key was generated by this scenario and removed with it',
      ]
    } finally {
      // The same removal again, for the paths that never reached it: an
      // assertion above throwing must not be how a key survives.
      fs.rmSync(keyDir, { recursive: true, force: true })
    }
  },
}

// ── 10. A Private repository, opened by the credential helper ───────────────

/**
 * The whole of ADR-0026 from the outside, with no double anywhere in it.
 *
 * Every seam below is stubbed somewhere in the unit suite — the nonce, the
 * verifier, the Claim, git's credential protocol — and each stub is reasonable
 * alone. What none of them can show is that the three pieces MEET: that git
 * calls the helper, that the helper's answer survives git's grammar (a value
 * ends at a newline) and the Basic userid split (a fingerprint holds a colon,
 * an armoured signature must not), and that what walgit verifies is the key
 * `ssh-keygen -lf` names. So here the keys are real, the challenge comes off
 * the wire, `ssh-keygen` signs and verifies, and the client is `git clone`.
 *
 * It is also the only place a REVOCATION is observed as a refusal rather than
 * as a changed field: the same clone command, run twice, either side of a push
 * that removes one line from `readers`.
 */

/** The seed this scenario's node derives its Read Challenge nonces from. */
const PRIVATE_SEED = 'walgit-e2e-private-seed'

/** An ed25519 keypair, and the fingerprint `ssh-keygen -lf` gives it. */
async function keypair(dir: string, name: string) {
  const file = path.join(dir, `key-${name}`)
  const generated = await sshKeygen('-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', file)
  assert(generated.status === 0, `ssh-keygen could not generate ${name}:\n${generated.out}`)
  const listed = await sshKeygen('-lf', `${file}.pub`)
  assert(listed.status === 0, `ssh-keygen -lf failed for ${name}:\n${listed.out}`)
  const fingerprint = fingerprintIn(listed.out)
  assert(fingerprint !== null, `ssh-keygen -lf named no fingerprint for ${name}`)
  return { key: file, pub: `${file}.pub`, fingerprint }
}

const privateReads: Scenario = {
  n: 10,
  name: 'Private reads — a stranger is refused, and the credential helper opens it with nothing typed',
  skip() {
    return credentialHelper() === null
      ? 'no agentgit credential helper here — set $AGENTGIT_CREDENTIAL_HELPER, or install @zabaca/agentgit'
      : null
  },
  async run(run) {
    const helper = credentialHelper()
    assert(helper !== null, 'the helper vanished between the skip check and the run')
    const repoId = run.repoId('private')
    const node = await run.node('private', {
      // Ownership, a certificate seed to sign a claim against, and the Private
      // seed the nonce is an HMAC of. `WALGIT_PUBLIC` because a deployment
      // token and a Read Challenge signature arrive in the SAME header: a
      // token-gated node is not a node a reader can present a key to.
      WALGIT_PUBLIC: '1',
      WALGIT_SIGNER_LISTS: '1',
      WALGIT_PUSH_CERT_SEED: 'walgit-e2e-private-cert-seed',
      WALGIT_PRIVATE_REPOS: PRIVATE_SEED,
    })
    const url = `http://127.0.0.1:${node.port}/${repoId}.git`
    const origin = `http://127.0.0.1:${node.port}`
    const keyDir = run.dir('private-keys')

    try {
      const owner = await keypair(keyDir, 'owner')
      const reader = await keypair(keyDir, 'reader')
      const stranger = await keypair(keyDir, 'stranger')

      // git, with the helper turned on for this origin exactly as `agentgit
      // setup` would write it, and with the key the reader is proving. The
      // harness clears `credential.helper` for every git it runs, so the only
      // helper in play is this one.
      const asReader = (dir: string, key: string, ...args: string[]) =>
        git(
          dir,
          '-c',
          `credential.${origin}.helper=${helper}`,
          '-c',
          `user.signingkey=${key}`,
          ...args,
        )

      const pushSigned = (dir: string, key: string, ...refspecs: string[]) =>
        asReader(dir, key, '-c', 'gpg.format=ssh', 'push', '--signed=yes', url, ...refspecs)

      /** A working copy of the list ref: no history in common with anything. */
      const listDir = async (label: string) => {
        const dir = run.dir(`list-${label}`)
        await gitOk(dir, 'init', '--quiet', '--initial-branch=signers')
        await gitOk(dir, 'config', 'user.email', 'e2e@walgit.test')
        await gitOk(dir, 'config', 'user.name', 'walgit e2e')
        return dir
      }

      // 1. A name with content, claimed by the owner's key.
      const work = run.dir('private-work')
      await gitOk(work, 'init', '--quiet', '--initial-branch=main')
      await gitOk(work, 'config', 'user.email', 'e2e@walgit.test')
      await gitOk(work, 'config', 'user.name', 'walgit e2e')
      const secret = await commit(work, 'the private contents\n')
      const seeded = await git(work, 'push', url, 'HEAD:refs/heads/main')
      assert(seeded.status === 0, `the anonymous seed push failed:\n${seeded.out}`)

      const claim = await listDir('claim')
      fs.writeFileSync(path.join(claim, 'signers'), `${owner.fingerprint}\n`)
      await gitOk(claim, 'add', 'signers')
      await gitOk(claim, 'commit', '--quiet', '-m', 'claim')
      const claimed = await pushSigned(claim, owner.key, `HEAD:${SIGNERS_REF}`)
      assert(claimed.status === 0, `the claim was refused:\n${claimed.out}`)

      // Still world-readable: a Signer List is not a Reader List, and the
      // negative below would be vacuous if this failed.
      const beforePrivate = await git(run.dir('clone-open'), 'clone', '--quiet', url, 'open')
      assert(
        beforePrivate.status === 0,
        `a claimed name refused a clone before it was Private:\n${beforePrivate.out}`,
      )

      // 2. `readers`, empty: Private, and only the Signer reads it.
      const writeReaders = async (label: string, lines: string[] | null, message: string) => {
        const dir = await listDir(label)
        const fetched = await asReader(dir, owner.key, 'fetch', '--quiet', url, SIGNERS_REF)
        assert(fetched.status === 0, `could not fetch the list ref:\n${fetched.out}`)
        await gitOk(dir, 'checkout', '--quiet', '-B', 'signers', 'FETCH_HEAD')
        if (lines === null) fs.rmSync(path.join(dir, 'readers'))
        else fs.writeFileSync(path.join(dir, 'readers'), lines.map((l) => `${l}\n`).join(''))
        await gitOk(dir, 'add', '--all')
        await gitOk(dir, 'commit', '--quiet', '-m', message)
        const pushed = await pushSigned(dir, owner.key, `HEAD:${SIGNERS_REF}`)
        assert(pushed.status === 0, `pushing ${message} was refused:\n${pushed.out}`)
      }
      await writeReaders('private', [], 'go private')

      // 3. A stranger, with a key and no place on either list, and then with no
      // credential at all. The raw request is checked too, because a clone
      // failing is compatible with the network being down.
      const strangerClone = async (label: string, key: string | null) => {
        const dir = run.dir(`clone-${label}`)
        return key === null
          ? git(dir, 'clone', '--quiet', url, label)
          : asReader(dir, key, 'clone', '--quiet', url, label)
      }
      const refusedStranger = await strangerClone('stranger', stranger.key)
      assert(refusedStranger.status !== 0, `a stranger CLONED a Private repository`)
      const refusedAnon = await strangerClone('anon', null)
      assert(refusedAnon.status !== 0, `an uncredentialed clone of a Private repository succeeded`)

      const bare = await fetch(`${url}/info/refs?service=git-upload-pack`)
      assert(bare.status === 401, `an unauthenticated fetch answered ${bare.status}, expected 401`)
      const challenged = bare.headers.get('www-authenticate') ?? ''
      // Two challenges, and both are load-bearing: `Basic` is the scheme git
      // is willing to carry an answer in, and `walgit-ssh` is the answer it is
      // carrying. A 401 offering only the second is one git reports as
      // `Authentication failed` without calling a helper at all.
      assert(
        challenged.includes('Basic realm=') && challenged.includes('walgit-ssh nonce='),
        `the 401 carried ${JSON.stringify(challenged)}, not a Read Challenge git can answer`,
      )
      const published = (await (await fetch(`${origin}${CHALLENGE_PATH}`)).json()) as {
        nonce: string
      }
      assert(
        challenged.includes(published.nonce),
        'the challenge in the 401 is not the nonce the host publishes',
      )

      // 4. The Signer clones it — through the real helper, with nothing typed.
      const ownerDir = run.dir('clone-owner')
      const ownerClone = await asReader(ownerDir, owner.key, 'clone', '--quiet', url, 'owner')
      assert(
        ownerClone.status === 0,
        `the Signer could not clone its own repository:\n${ownerClone.out}`,
      )
      const read = fs.readFileSync(path.join(ownerDir, 'owner', 'README'), 'utf8')
      assert(read === 'the private contents\n', `the clone read back ${JSON.stringify(read)}`)

      // 5. A second key, listed as a reader, clones. Nothing about it is a
      // Signer: it cannot push, and does not need to.
      const beforeGrant = await strangerClone('reader-before', reader.key)
      assert(beforeGrant.status !== 0, 'the reader cloned before it was listed')
      await writeReaders('grant', [reader.fingerprint], 'grant the reader')
      const readerDir = run.dir('clone-reader')
      const readerClone = await asReader(readerDir, reader.key, 'clone', '--quiet', url, 'reader')
      assert(readerClone.status === 0, `a listed reader was refused:\n${readerClone.out}`)
      assert(
        (await gitOk(path.join(readerDir, 'reader'), 'rev-parse', 'HEAD')).trim() === secret,
        'the listed reader cloned something other than what was pushed',
      )

      // 6. Revoked: the same command, refused.
      await writeReaders('revoke', [], 'revoke the reader')
      const afterRevoke = await strangerClone('reader-after', reader.key)
      assert(afterRevoke.status !== 0, 'a revoked reader still cloned the repository')

      // 7. The file removed: world-readable again, for anyone, with no
      // credential. Presence is the switch, in both directions.
      await writeReaders('open', null, 'no longer private')
      const reopened = await strangerClone('reopened', null)
      assert(
        reopened.status === 0,
        `the repository stayed refused after readers was removed:\n${reopened.out}`,
      )

      return [
        `${repoId} claimed by ${owner.fingerprint.slice(0, 20)}… and made Private with an empty readers`,
        `an unauthenticated fetch answered 401 with ${challenged.slice(0, 32)}…, the nonce ${CHALLENGE_PATH} publishes`,
        `a stranger's key and an uncredentialed clone were both refused; the Signer cloned ${secret.slice(0, 8)} through ${helper}`,
        'a second key listed in readers cloned, and the same command was refused once it was revoked',
        'removing the readers file made it world-readable again — cloned with no credential at all',
        'the helper is the shipped @zabaca/agentgit client: git called it, and nothing was typed',
      ]
    } finally {
      fs.rmSync(keyDir, { recursive: true, force: true })
    }
  },
}

// ── 13. A private server, and a key with a repository of its own ────────────

/**
 * docs/adr/0032 from the outside, on a server that asks for a credential: the
 * keys are real, git's credential helper answers the 401, and `git push
 * --signed=yes` is what the hooks judge.
 */
const keyRepositories: Scenario = {
  n: 13,
  name: 'Admitted keys — a key claims a free name, and the admin token hands it to another',
  skip: () => privateReads.skip?.() ?? null,
  async run(run) {
    const helper = credentialHelper()
    assert(helper !== null, 'the helper vanished between the skip check and the run')
    const repoId = run.repoId('keyed')
    const keyDir = run.dir('keyed-keys')

    try {
      const owner = await keypair(keyDir, 'owner')
      const other = await keypair(keyDir, 'other')
      // Not `WALGIT_PUBLIC`: the node asks for a credential.
      const node = await run.node('keyed', {
        WALGIT_SIGNER_LISTS: '1',
        WALGIT_PUSH_CERT_SEED: 'walgit-e2e-keyed-cert-seed',
        WALGIT_PRIVATE_REPOS: PRIVATE_SEED,
        WALGIT_ADMITTED_KEYS: `${owner.fingerprint},${other.fingerprint}`,
      })
      const origin = `http://127.0.0.1:${node.port}`
      const url = `${origin}/${repoId}.git`
      const withKey = (dir: string, key: string, ...args: string[]) =>
        git(
          dir,
          '-c',
          `credential.${origin}.helper=${helper}`,
          '-c',
          `user.signingkey=${key}`,
          '-c',
          'gpg.format=ssh',
          ...args,
        )
      const push = (dir: string, key: string, ...refspecs: string[]) =>
        withKey(dir, key, 'push', '--atomic', '--signed=yes', url, ...refspecs)
      const clone = (key: string, label: string) =>
        withKey(run.dir(`keyed-${label}`), key, 'clone', '--quiet', url, label)

      // 1. A free name, made by one push of `main` and the list.
      const work = run.dir('keyed-work')
      await gitOk(work, 'init', '--quiet', '--initial-branch=main')
      await gitOk(work, 'config', 'user.email', 'e2e@walgit.test')
      await gitOk(work, 'config', 'user.name', 'walgit e2e')
      const first = await commit(work, 'a key made this\n')
      await gitOk(work, 'checkout', '--quiet', '--orphan', 'list')
      await gitOk(work, 'rm', '--quiet', '-rf', '.')
      const list = async (fingerprint: string) => {
        fs.writeFileSync(path.join(work, 'signers'), `${fingerprint}\n`)
        await gitOk(work, 'add', 'signers')
        await gitOk(work, 'commit', '--quiet', '-m', 'list')
      }
      await list(owner.fingerprint)
      const claimed = await push(work, owner.key, 'main', `list:${SIGNERS_REF}`)
      assert(claimed.status === 0, `the claim was refused:\n${claimed.out}`)

      const cloned = await clone(owner.key, 'owner')
      assert(cloned.status === 0, `the key could not clone what it made:\n${cloned.out}`)

      // 2. Another admitted key is refused both.
      assert((await clone(other.key, 'other-before')).status !== 0, 'another key cloned it')
      const intruded = await push(work, other.key, 'main:refs/heads/intruder')
      assert(intruded.status !== 0, `another key PUSHED to it:\n${intruded.out}`)

      // 3. Handed over with the admin token, whose push is not signed.
      await list(other.fingerprint)
      const handed = await git(work, 'push', node.origin(repoId), `list:${SIGNERS_REF}`)
      assert(handed.status === 0, `the admin token could not hand it over:\n${handed.out}`)

      const late = await push(work, owner.key, 'main:refs/heads/late')
      assert(late.status !== 0, `the first key still pushes:\n${late.out}`)
      assert((await clone(owner.key, 'owner-after')).status !== 0, 'the first key still reads')
      const second = await clone(other.key, 'other-after')
      assert(second.status === 0, `the second key cannot read it:\n${second.out}`)

      return [
        `${repoId} made by one --atomic signed push of main (${first.slice(0, 8)}) and its list`,
        'the key that made it cloned it; another admitted key was refused a clone and a push',
        'the admin token replaced the list unsigned, after which the first key was refused both',
        'the key it was handed to cloned it',
      ]
    } finally {
      fs.rmSync(keyDir, { recursive: true, force: true })
    }
  },
}

// ── 11. The first push to a free name ───────────────────────────────────────

/**
 * A free name has no refs, and git handles that state badly in two directions.
 *
 * `push.negotiate=true` — set globally in some agent sandboxes — makes the
 * FIRST push to a name print `fatal: expected 'acknowledgments', received
 * 'packfile'` before it succeeds, which an agent reading the output treats as a
 * refusal. And a read of a name nobody has pushed to must not bring it into
 * existence: pushing is what creates a name here, so `ls-remote` on a free one
 * has to answer empty and leave the disk untouched.
 *
 * Both are asserted against the real `git` client, because both are claims
 * about what git PRINTS and what it does next — neither survives a double.
 */
const firstPushToAFreeName: Scenario = {
  n: 11,
  name: 'The first push to a free name — clean under push.negotiate, and a read creates nothing',
  async run(run) {
    const node = await run.node('negotiate')
    const repoId = run.repoId('negotiate')

    // A read of a name nobody has pushed to.
    const free = run.repoId('untouched')
    const lsRemote = await git(run.dir('ls-remote'), 'ls-remote', node.origin(free))
    assert(lsRemote.status === 0, `ls-remote on a free name failed:\n${lsRemote.out}`)
    assert(lsRemote.out.trim() === '', `ls-remote on a free name printed:\n${lsRemote.out}`)
    const onDisk = fs.existsSync(path.join(node.reposDir, `${free}.git`))
    assert(!onDisk, `reading the free name ${free} left a repository on disk`)

    // Cloning one is the same read, and it has to leave the clone on the branch
    // a first push would create — `master` here would be an empty working tree
    // that reads as data loss the moment someone pushes `main`.
    const freeClone = path.join(run.dir('free-clone'), 'free')
    const cloned = await git(run.dir('free-clone'), 'clone', node.origin(free), freeClone)
    assert(cloned.status === 0, `cloning a free name failed:\n${cloned.out}`)
    const head = (await gitOk(freeClone, 'symbolic-ref', 'HEAD')).trim()
    assert(
      head === 'refs/heads/main',
      `a clone of a free name is on ${head}, expected refs/heads/main`,
    )
    assert(
      !fs.existsSync(path.join(node.reposDir, `${free}.git`)),
      `cloning the free name ${free} left a repository on disk`,
    )

    // The first push, with negotiation on.
    const work = run.dir('negotiate-work')
    await gitOk(work, 'init', '--quiet', '--initial-branch=main', '.')
    await gitOk(work, 'config', 'user.email', 'e2e@walgit.test')
    await gitOk(work, 'config', 'user.name', 'walgit e2e')
    const first = await commit(work, 'first\n')

    const pushed = await git(
      work,
      '-c',
      'push.negotiate=true',
      'push',
      node.origin(repoId),
      'HEAD:refs/heads/main',
    )
    assert(pushed.status === 0, `first push failed:\n${pushed.out}`)
    const noisy = pushed.out
      .split('\n')
      .filter((line) => line.startsWith('fatal:') || line.startsWith('warning: push negotiation'))
    assert(noisy.length === 0, `first push printed:\n${noisy.join('\n')}`)

    // The second push is the regression side: negotiation against a repository
    // that DOES have refs still runs through real upload-pack.
    const second = await commit(work, 'second\n')
    const again = await git(
      work,
      '-c',
      'push.negotiate=true',
      'push',
      node.origin(repoId),
      'HEAD:refs/heads/main',
    )
    assert(again.status === 0, `second push failed:\n${again.out}`)
    const noisyAgain = again.out
      .split('\n')
      .filter((line) => line.startsWith('fatal:') || line.startsWith('warning: push negotiation'))
    assert(noisyAgain.length === 0, `second push printed:\n${noisyAgain.join('\n')}`)

    const { index } = await loadIndex(run.store, repoId)
    assert(
      index.refs['refs/heads/main'] === second,
      `the log names ${index.refs['refs/heads/main']}, expected ${second}`,
    )

    // And the name is clonable afterwards, which is what proves the empty
    // answers did not leave the repository in a state git cannot read.
    const back = await clone(run, node, repoId, 'negotiated')
    const served = (await gitOk(back, 'rev-parse', 'HEAD')).trim()
    assert(served === second, `clone served ${served}, expected ${second}`)

    return [
      `ls-remote and clone of the free name ${free} exited 0 on refs/heads/main, and created nothing on disk`,
      `first push of ${first.slice(0, 8)} under push.negotiate=true printed no fatal: and no negotiation warning`,
      `second push of ${second.slice(0, 8)} was equally clean, and a clone came back at it`,
    ]
  },
}

/**
 * Scenario 12 — the web view: a real push, then the repository page.
 *
 * The browse endpoint is the one read that goes through git plumbing on the
 * Cache, so it is the one the unit tests cannot finish the argument about: they
 * stub `ls-tree`, and what a tree actually contains is a question only real git
 * answers. This pushes a fixture with nested directories on a branch whose name
 * contains a slash, then browses it over HTTP against the running node — and
 * then again from a node with an empty repos directory, which is the cold path
 * where the Cache has to be Materialized from the log before there is a tree to
 * read at all.
 *
 * The page is rendered by the very function the Worker renders it with
 * (`browseResponse`, `shared/browse.ts`), over the real container answer, so
 * the edge half is proved here and not only against a stub.
 */
const webBrowse: Scenario = {
  n: 12,
  name: 'Web browse — refs and a tree, over HTTP, warm and from a cold node',
  async run(run) {
    const node = await run.node('browse', { WALGIT_WEB: '1' })
    const repoId = run.repoId('browse')

    const work = run.dir('browse-work')
    await gitOk(work, 'init', '--quiet', '--initial-branch=main', '.')
    await gitOk(work, 'config', 'user.email', 'e2e@walgit.test')
    await gitOk(work, 'config', 'user.name', 'walgit e2e')
    fs.mkdirSync(path.join(work, 'src/deep'), { recursive: true })
    fs.writeFileSync(path.join(work, 'src/index.ts'), 'export {}\n')
    fs.writeFileSync(path.join(work, 'src/deep/leaf.txt'), 'leaf\n')
    fs.writeFileSync(path.join(work, 'README.md'), 'fixture\n')
    // A file whose bytes are not text, and whose NAME says otherwise: the raw
    // read must choose its type from the content, never from the extension.
    fs.writeFileSync(path.join(work, 'logo.png'), Buffer.from([0x89, 0x50, 0x00, 0x4e, 0x47]))
    fs.writeFileSync(path.join(work, 'index.html'), '<h1>pushed markup</h1>\n')
    await gitOk(work, 'add', '-A')
    await gitOk(work, 'commit', '--quiet', '-m', 'fixture')
    const tip = (await gitOk(work, 'rev-parse', 'HEAD')).trim()

    // Sixty commits, so one page of fifty is a page and a bit — the only way
    // to prove the cursor actually moves.
    for (let i = 0; i < 59; i++) {
      fs.writeFileSync(path.join(work, 'log.txt'), `${i}\n`)
      await gitOk(work, 'add', '-A')
      await gitOk(work, 'commit', '--quiet', '-m', `change ${i}`)
    }

    // A branch whose name contains a slash: the case a URL cannot resolve on
    // its own, and the whole reason the ref/path split is the Index's job.
    await gitOk(work, 'branch', 'feature/x')
    const pushed = await git(work, 'push', node.origin(repoId), 'main', 'feature/x')
    assert(pushed.status === 0, `push failed:\n${pushed.out}`)

    /** One browse, as the edge makes it: the container's own endpoint. */
    const browse = async (where: WalgitNode, query: string) => {
      const res = await fetch(`http://127.0.0.1:${where.port}${BROWSE_PATH}${query}`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      const text = await res.text()
      assert(res.status === 200, `browse ${query} answered ${res.status}: ${text}`)
      return JSON.parse(text) as BrowseTreeAnswer
    }

    const root = await browse(node, `?repo=${repoId}&op=tree`)
    assert(
      root.defaultBranch === 'refs/heads/main',
      `default branch is ${root.defaultBranch}, expected refs/heads/main`,
    )
    assert(root.ref === 'refs/heads/main', `root read at ${root.ref}`)
    const rootNames = root.entries.map((entry) => entry.name).toSorted()
    assert(
      rootNames.join(' ') === 'README.md index.html log.txt logo.png src',
      `the root lists ${rootNames.join(' ')}`,
    )
    const src = root.entries.find((entry) => entry.name === 'src')
    assert(src?.kind === 'tree', `src is ${src?.kind}, expected tree`)
    // One level, never recursive: `src/index.ts` is inside `src`.
    assert(
      !rootNames.includes('index.ts'),
      `the root listed a file from inside src: ${rootNames.join(' ')}`,
    )

    // `op=refs` answers the same repository without touching the Cache at all,
    // which is the half a page that only needs a ref list asks for.
    const refsOnly = await browse(node, `?repo=${repoId}&op=refs`)
    assert(
      refsOnly.refs.map((ref) => ref.name).join(' ') === 'refs/heads/feature/x refs/heads/main',
      `op=refs named ${refsOnly.refs.map((ref) => ref.name).join(' ')}`,
    )
    assert(
      (refsOnly as { entries?: unknown }).entries === undefined,
      'op=refs answered with a tree, which is the read it exists to avoid',
    )

    // The branch with a slash in its name, and a directory under it, in the
    // one run-together remainder a browse URL carries.
    const deep = await browse(
      node,
      `?repo=${repoId}&op=tree&ref=${encodeURIComponent('feature/x/src/deep')}`,
    )
    assert(
      deep.ref === 'refs/heads/feature/x' && deep.path === 'src/deep',
      `split gave ${deep.ref} + ${deep.path}, expected refs/heads/feature/x + src/deep`,
    )
    assert(
      deep.entries.map((entry) => entry.name).join(' ') === 'leaf.txt',
      `src/deep lists ${deep.entries.map((entry) => entry.name).join(' ')}, expected leaf.txt`,
    )

    // A name nobody has pushed to is 404, and browsing it creates nothing.
    const free = run.repoId('browse-free')
    const missing = await fetch(
      `http://127.0.0.1:${node.port}${BROWSE_PATH}?repo=${free}&op=tree`,
      { headers: { authorization: `Bearer ${TOKEN}` } },
    )
    assert(missing.status === 404, `browsing a free name answered ${missing.status}`)
    assert(
      !fs.existsSync(path.join(node.reposDir, `${free}.git`)),
      `browsing the free name ${free} left a repository on disk`,
    )

    // The page itself, rendered by the function the Worker renders it with,
    // over the answer the container just gave.
    const route = wantsBrowse('GET', `/${repoId}`)
    assert(route !== null, `/${repoId} is not a browse URL`)
    const page = await browseResponse(
      route,
      { accept: 'text/html', before: null },
      {
        caps: capabilitiesFrom({ WALGIT_WEB: '1', WALGIT_PUBLIC: '1' }),
        ask: async (query) => {
          const res = await fetch(`http://127.0.0.1:${node.port}${BROWSE_PATH}${query}`, {
            headers: { authorization: `Bearer ${TOKEN}` },
          })
          return {
            status: res.status,
            text: await res.text(),
            contentType: res.headers.get('content-type') ?? '',
            served: res.headers.get(SERVED_HEADER) !== null,
            reject: res.headers.get(REJECT_HEADER) ?? '',
            challenges: [],
          }
        },
      },
    )
    assert(page.status === 200, `the page answered ${page.status}`)
    assert(
      page.body.includes(`<a href="/${repoId}/tree/main/src">src/</a>`),
      `the page has no link into src:\n${page.body}`,
    )
    assert(page.headers['x-robots-tag'] === 'noindex', 'the page is missing its noindex header')
    assert(
      (page.headers['content-security-policy'] ?? '').includes("default-src 'none'"),
      'the page is missing its CSP',
    )
    // The container answered it, which is what lets the edge classify a
    // refusal as the container's rather than as its own.
    assert(page.upstream.served, 'the browse answer carried no served stamp')

    // ── The file, its bytes, the README and the history ─────────────────
    //
    // Everything below is the same container endpoint, over real git.

    /** One browse answer, whatever op it is. */
    const ask = async (query: string) => {
      const res = await fetch(`http://127.0.0.1:${node.port}${BROWSE_PATH}${query}`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      return res
    }

    const blobRes = await ask(`?repo=${repoId}&op=blob&ref=main&path=src%2Findex.ts`)
    assert(blobRes.status === 200, `op=blob answered ${blobRes.status}`)
    const blob = (await blobRes.json()) as {
      text: string | null
      size: number
      binary: boolean
      oversize: boolean
    }
    assert(blob.text === 'export {}\n', `the file read as ${JSON.stringify(blob.text)}`)
    assert(blob.size === 10, `the file weighed ${blob.size}, expected 10`)
    assert(!blob.binary && !blob.oversize, 'a ten-byte source file was not plain text')

    const binaryBlob = (await (
      await ask(`?repo=${repoId}&op=blob&ref=main&path=logo.png`)
    ).json()) as {
      binary: boolean
      text: string | null
    }
    assert(binaryBlob.binary, 'a NUL-bearing file was not detected as binary')
    assert(binaryBlob.text === null, 'a binary file carried text')

    // Raw: the type comes from the content. A pushed `index.html` is still
    // plain text, which is what keeps walgit's origin walgit's.
    const rawHtml = await ask(`?repo=${repoId}&op=raw&ref=main&path=index.html`)
    assert(
      rawHtml.headers.get('content-type') === 'text/plain; charset=utf-8',
      `a pushed index.html was served as ${rawHtml.headers.get('content-type')}`,
    )
    assert(
      rawHtml.headers.get('x-content-type-options') === 'nosniff',
      'a raw text file was not marked nosniff',
    )
    const rawBinary = await ask(`?repo=${repoId}&op=raw&ref=main&path=logo.png`)
    assert(
      rawBinary.headers.get('content-type') === 'application/octet-stream',
      `a binary file was served as ${rawBinary.headers.get('content-type')}`,
    )
    assert(
      (rawBinary.headers.get('content-disposition') ?? '').startsWith('attachment'),
      'a binary file was not an attachment',
    )
    const downloaded = new Uint8Array(await rawBinary.arrayBuffer())
    assert(
      downloaded.length === 5 && downloaded[0] === 0x89 && downloaded[2] === 0x00,
      `the downloaded bytes were ${Array.from(downloaded).join(',')}`,
    )

    // The README rides with the root listing.
    const withReadme = await browse(node, `?repo=${repoId}&op=tree`)
    const readme = (withReadme as { readme?: { name: string; text: string } }).readme
    assert(readme?.name === 'README.md', `the root carried README ${readme?.name}`)
    assert(readme?.text === 'fixture\n', `the README read as ${JSON.stringify(readme?.text)}`)

    // History, two pages of it. Sixty commits: fifty, then ten.
    const logPage = async (before?: string) => {
      const res = await ask(
        `?repo=${repoId}&op=log&ref=main${before === undefined ? '' : `&before=${before}`}`,
      )
      assert(res.status === 200, `op=log answered ${res.status}`)
      return (await res.json()) as { commits: { oid: string }[]; next: string | null }
    }
    const first = await logPage()
    assert(first.commits.length === 50, `the first page held ${first.commits.length}, expected 50`)
    assert(first.next !== null, 'a full first page named no next cursor')
    assert(
      first.commits[0]!.oid === (await gitOk(work, 'rev-parse', 'main')).trim(),
      'the history did not start at the tip',
    )
    const second = await logPage(first.next!)
    assert(
      second.commits.length === 10,
      `the second page held ${second.commits.length}, expected 10`,
    )
    assert(second.next === null, 'the end of a 60-commit history named a next page')
    // The cursor is exclusive to a reader: no commit appears on both pages.
    const firstOids = new Set(first.commits.map((entry) => entry.oid))
    assert(
      second.commits.every((entry) => !firstOids.has(entry.oid)),
      'a commit appeared on both pages of the history',
    )

    // A cursor git would happily resolve but walgit will not read.
    const badCursor = await ask(`?repo=${repoId}&op=log&ref=main&before=HEAD`)
    assert(badCursor.status === 400, `a malformed cursor answered ${badCursor.status}`)

    // A cold node: its own empty repos directory, the same log. Everything
    // above has to be true again, which it can only be by Materializing.
    const cold = await run.node('browse-cold', { WALGIT_WEB: '1' })
    assert(
      !fs.existsSync(path.join(cold.reposDir, `${repoId}.git`)),
      'the cold node started with the repository already on disk',
    )
    const coldRoot = await browse(cold, `?repo=${repoId}&op=tree`)
    assert(
      coldRoot.entries
        .map((entry) => entry.name)
        .toSorted()
        .join(' ') === 'README.md index.html log.txt logo.png src',
      `the cold node listed ${coldRoot.entries.map((entry) => entry.name).join(' ')}`,
    )
    assert(
      coldRoot.refs.some((ref) => ref.name === 'refs/heads/feature/x'),
      'the cold node did not name the slashed branch',
    )

    return [
      `pushed ${tip.slice(0, 8)} on main and feature/x, then browsed /${repoId} over HTTP: ${rootNames.join(', ')}`,
      'op=refs named both branches without reading a tree',
      'the slashed branch and a nested directory resolved from one run-together URL remainder',
      `a browse of the free name ${free} answered 404 and created nothing on disk`,
      'a node with an empty repos directory served the same tree after materializing',
      'op=blob read a source file and detected a NUL-bearing one as binary',
      'raw chose text/plain for a pushed index.html and an octet-stream attachment for a PNG',
      'the root listing carried its README, and 60 commits paged 50 then 10 with no overlap',
    ]
  },
}

export const SCENARIOS: Scenario[] = [
  durability,
  noPhantomAcks,
  linearizability,
  coldRestoreFidelity,
  compactionSafety,
  idleRoundTrip,
  restoreLatency,
  refEvents,
  pushProvenance,
  privateReads,
  firstPushToAFreeName,
  webBrowse,
  keyRepositories,
]
