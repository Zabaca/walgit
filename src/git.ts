/**
 * The one place walgit runs a git plumbing command.
 *
 * walgit's whole premise is that vanilla git runs on local disk, so git is
 * spawned constantly — `init --bare`, `config`, `index-pack`, `for-each-ref`,
 * `cat-file --batch-check`, `repack -adf`. Before this module those six lived in
 * four files behind two byte-identical private `run` helpers and two bare
 * `spawnSync` calls, each with its own idea of what a failure looks like.
 *
 * It covers the commands walgit runs and READS. It deliberately does not cover
 * the two places git is not a subprocess to be read but a transport to be
 * handed the socket: `git-backend.ts` runs `git http-backend`
 * with inherited stdio, and `git-backend.ts` streams `git http-backend` as CGI.
 * Both speak the pack protocol on their own stdio and must never be buffered.
 *
 * **Hygiene is this module's job, not the caller's.** Two kinds of input reach
 * git here, and neither is safe left as it arrives:
 *
 *   - **Arguments.** A ref, an oid or a path is DATA, and git reads an argument
 *     beginning with `-` as an option wherever one is allowed. So a caller
 *     never concatenates them into `args`: revisions go in `operands` (placed
 *     after git's own `--end-of-options` fence) and paths go in `paths` (after
 *     `--`). `args` is the subcommand and its flags, which this repository
 *     writes and nobody else supplies.
 *   - **The environment.** Every inherited `GIT_*` variable is dropped at
 *     spawn. A global or system git config that sets `core.hooksPath`
 *     redirects `git-receive-pack` away from `$GIT_DIR/hooks`, so walgit's
 *     `pre-receive` and `reference-transaction` never run and a push is
 *     acknowledged with nothing written to the log — the one outcome
 *     docs/adr/0007 exists to prevent. Dropping `GIT_CONFIG_GLOBAL` would
 *     RE-OPEN that door (`e2e/harness.ts` sets it to `/dev/null` precisely to
 *     close it), so the strip is paired with pinning both config paths at
 *     `/dev/null` here. A caller that needs a variable says so in `env`.
 *
 * It covers the commands walgit runs and READS. It deliberately does not cover
 * the two places git is not a subprocess to be read but a transport to be
 * handed the socket: `git-backend.ts` runs `git http-backend` with inherited
 * stdio, and streams it as CGI. Both speak the pack protocol on their own
 * stdio and must never be buffered — and both are given an explicit
 * environment of their own for the same reason this one is.
 */

import { spawnSync } from 'node:child_process'

export interface GitResult {
  /** git's exit code. `null` from spawnSync (killed by signal) reads as 1. */
  status: number
  stdout: string
  stderr: string
}

export interface GitOptions {
  /** Fed to the command on stdin, e.g. the oid list `cat-file` batches over. */
  input?: string
  /**
   * The repository, named rather than discovered. git's own discovery walks up
   * from the working directory and would find whichever repository the process
   * happens to sit in — which for a hook or a CLI command is not necessarily
   * the one being operated on.
   */
  gitDir?: string
  /**
   * Revisions, oids and other non-path operands. Placed after
   * `--end-of-options`, so `-p` or `--output=x` arriving as a ref name is read
   * as the ref it is.
   */
  operands?: readonly string[]
  /** Pathspecs. Placed after `--`, which is git's fence for exactly this. */
  paths?: readonly string[]
  /**
   * Variables to set on the child on top of the stripped environment. An
   * `undefined` value removes one. This is the only way a `GIT_*` variable
   * reaches git from here.
   */
  env?: Record<string, string | undefined>
  /**
   * Keep the three variables git itself sets so a hook can see the objects a
   * push is offering (`GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`,
   * `GIT_QUARANTINE_PATH`).
   *
   * Only `pre-receive`'s verdicts need it — they ask git about commits that are
   * still in the quarantine and not yet in the repository — and it is opt-in
   * rather than inherited because for every other caller the variable points at
   * an object store that has nothing to do with the command being run.
   */
  inheritObjects?: boolean
}

/** What git sets for a hook so the pushed objects are readable. */
const QUARANTINE_VARS = [
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_QUARANTINE_PATH',
] as const

/**
 * The child's environment: the parent's, minus every `GIT_*`, with ambient
 * config pinned out of the way and the caller's additions last.
 */
function childEnv(opts: GitOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value
  }
  env.GIT_CONFIG_GLOBAL = '/dev/null'
  env.GIT_CONFIG_SYSTEM = '/dev/null'
  if (opts.inheritObjects) {
    for (const name of QUARANTINE_VARS) {
      const value = process.env[name]
      if (value !== undefined) env[name] = value
    }
  }
  for (const [key, value] of Object.entries(opts.env ?? {})) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  return env
}

/** The full argument vector, with git's two fences where they belong. */
function argv(args: readonly string[], opts: GitOptions): string[] {
  const operands = opts.operands ?? []
  const paths = opts.paths ?? []
  return [
    ...(opts.gitDir ? ['--git-dir', opts.gitDir] : []),
    ...args,
    ...(operands.length > 0 ? ['--end-of-options', ...operands] : []),
    ...(paths.length > 0 ? ['--', ...paths] : []),
  ]
}

/**
 * Run git and return what it said. A non-zero exit is a VALUE, not a throw —
 * several callers branch on it (`config --get` on an unset key, a `verify` that
 * reports rather than fails), and turning those into exceptions would make the
 * normal case an error path.
 */
/**
 * How much output one git command may produce before it is cut off.
 *
 * Raised from the runtime's 1 MiB default, which `for-each-ref` on a repository
 * with tens of thousands of refs exceeds. Overrunning it is not the clean
 * failure it looks like: the buffer can come back TRUNCATED with a zero exit,
 * so a caller that trusts the exit status reads a shorter answer than git gave.
 * Every caller here reads git's output for meaning, so the cap is set well past
 * anything walgit asks for rather than left where a real repository meets it.
 */
const MAX_BUFFER = 64 * 1024 * 1024

export function git(args: readonly string[], opts: GitOptions = {}): GitResult {
  const res = spawnSync('git', argv(args, opts), {
    encoding: 'utf8',
    input: opts.input,
    maxBuffer: MAX_BUFFER,
    env: childEnv(opts),
  })
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  }
}

/**
 * git, where the output is BYTES rather than text.
 *
 * One caller: reading a blob (`src/browse.ts`). A repository holds whatever was
 * pushed to it, and decoding a PNG as UTF-8 replaces every byte git actually
 * stored with U+FFFD — which is both the wrong file to hand back and a NUL
 * sniff that says "text". `stderr` stays a string, because a diagnostic is one.
 */
export function gitBytes(
  args: readonly string[],
  opts: GitOptions = {},
): { status: number; stdout: Uint8Array; stderr: string } {
  const res = spawnSync('git', argv(args, opts), {
    input: opts.input,
    maxBuffer: MAX_BUFFER,
    env: childEnv(opts),
  })
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? new Uint8Array(),
    stderr: res.stderr?.toString('utf8') ?? '',
  }
}

/**
 * git, where both the output and the time are deliberately BOUNDED rather than
 * merely buffered.
 *
 * One caller: the compare (`src/browse.ts`), whose cost is whatever two refs
 * make it and is not something a request may let grow to `MAX_BUFFER` or hold
 * the process for. Past `limit` bytes of stdout the child is killed and what
 * was read so far comes back cut at `limit` as `overflowed` — the cut is the
 * caller's to present, never a failure. Past `timeoutMs` the child is killed
 * and the answer is `timed-out`. A zero exit is not trusted for completeness:
 * the runtime reports an overrun as `ENOBUFS` with a killed child, and that is
 * the signal read — and only when it was STDOUT that overran, since stderr
 * filling the same buffer raises the same code with nothing on stdout.
 */
export function gitBounded(
  args: readonly string[],
  bounds: { limit: number; timeoutMs: number },
  opts: GitOptions = {},
): {
  outcome: 'ok' | 'overflowed' | 'timed-out' | 'failed'
  stdout: Uint8Array
  stderr: string
} {
  const res = spawnSync('git', argv(args, opts), {
    input: opts.input,
    maxBuffer: bounds.limit,
    timeout: bounds.timeoutMs,
    env: childEnv(opts),
  })
  const code = (res.error as NodeJS.ErrnoException | undefined)?.code
  const stdout = res.stdout ?? new Uint8Array()
  const stderr = res.stderr?.toString('utf8') ?? ''
  if (code === 'ETIMEDOUT') return { outcome: 'timed-out', stdout: new Uint8Array(), stderr }
  if (
    stdout.byteLength >= bounds.limit &&
    (code === 'ENOBUFS' || stdout.byteLength > bounds.limit)
  ) {
    return { outcome: 'overflowed', stdout: stdout.subarray(0, bounds.limit), stderr }
  }
  if (res.error || res.status !== 0) return { outcome: 'failed', stdout, stderr }
  return { outcome: 'ok', stdout, stderr }
}

/**
 * `gitBounded` that does not block the event loop.
 *
 * `gitBounded` is `spawnSync`: for as long as git runs, up to `timeoutMs`, the
 * one Bun process that also pipes every clone and push body does nothing else.
 * A compare is the caller that can make that long, and its cost is set by
 * whoever pushed the two refs, so one tenant's slow diff stalled every
 * tenant's traffic. This is the same contract (`limit` bytes of stdout, then
 * the child is killed and the cut-off bytes come back as `overflowed`; past
 * `timeoutMs` it is killed and the answer is `timed-out`), run through
 * `Bun.spawn` so the loop keeps serving while git works.
 *
 * `signal`, when given, ends the wait the way the deadline does: the caller
 * stopped listening (a client that disconnected), so git is killed at once and
 * the answer is `timed-out`. Without it a compare nobody will read would hold
 * its slot in the gate, and the CPU, for the rest of its budget.
 *
 * Stderr is drained and kept only up to `STDERR_KEEP` bytes: a child that fills
 * an unread pipe blocks, which here would read as a timeout, and an unbounded
 * read of it would be the memory bound this function exists to provide.
 */
const STDERR_KEEP = 64 * 1024

export async function gitBoundedAsync(
  args: readonly string[],
  bounds: { limit: number; timeoutMs: number; signal?: AbortSignal },
  opts: GitOptions = {},
): Promise<{
  outcome: 'ok' | 'overflowed' | 'timed-out' | 'failed'
  stdout: Uint8Array
  stderr: string
}> {
  // Nobody is waiting: do not start git only to kill it.
  if (bounds.signal?.aborted) return { outcome: 'timed-out', stdout: new Uint8Array(), stderr: '' }
  const child = Bun.spawn(['git', ...argv(args, opts)], {
    env: childEnv(opts),
    stdin: opts.input === undefined ? 'ignore' : new TextEncoder().encode(opts.input),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  let timedOut = false
  let overflowed = false
  const outReader = child.stdout.getReader()
  const errReader = child.stderr.getReader()
  // Kill the child AND stop reading. Killing alone is not enough: a process git
  // started (a hook, an alias) can hold the pipe open past git's own death, and
  // waiting for end-of-file would make a timeout take as long as the thing it
  // was meant to cut short.
  const stop = () => {
    child.kill('SIGKILL')
    void outReader.cancel().catch(() => undefined)
    void errReader.cancel().catch(() => undefined)
  }
  const giveUp = () => {
    timedOut = true
    stop()
  }
  const timer = setTimeout(giveUp, Math.max(1, bounds.timeoutMs))
  bounds.signal?.addEventListener('abort', giveUp, { once: true })

  const readStdout = async (): Promise<Uint8Array> => {
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await outReader.read()
      if (done) break
      if (total + value.byteLength > bounds.limit) {
        const keep = bounds.limit - total
        if (keep > 0) chunks.push(value.subarray(0, keep))
        total = bounds.limit
        overflowed = true
        stop()
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
    const out = new Uint8Array(total)
    let at = 0
    for (const chunk of chunks) {
      out.set(chunk, at)
      at += chunk.byteLength
    }
    return out
  }

  const readStderr = async (): Promise<string> => {
    const chunks: Uint8Array[] = []
    let kept = 0
    for (;;) {
      const { done, value } = await errReader.read()
      if (done) break
      if (kept < STDERR_KEEP) {
        const piece = value.subarray(0, STDERR_KEEP - kept)
        chunks.push(piece)
        kept += piece.byteLength
      }
    }
    return new TextDecoder().decode(Buffer.concat(chunks))
  }

  try {
    const [stdout, stderr, status] = await Promise.all([readStdout(), readStderr(), child.exited])
    if (timedOut) return { outcome: 'timed-out', stdout: new Uint8Array(), stderr }
    if (overflowed) return { outcome: 'overflowed', stdout, stderr }
    if (status !== 0) return { outcome: 'failed', stdout, stderr }
    return { outcome: 'ok', stdout, stderr }
  } finally {
    clearTimeout(timer)
    bounds.signal?.removeEventListener('abort', giveUp)
  }
}

/** git, where a non-zero exit is a bug rather than an answer. */
export function gitOrThrow(args: readonly string[], opts: GitOptions = {}): GitResult {
  const res = git(args, opts)
  if (res.status !== 0) {
    throw new Error(`git ${argv(args, opts).join(' ')} failed: ${res.stderr.trim()}`)
  }
  return res
}

/**
 * `gitAsync` under a deadline: the child is killed once `timeoutMs` passes and
 * the answer says so (`timedOut`), with whatever it had written by then.
 *
 * For work on the request path that a caller can make arbitrarily expensive —
 * a merge's three-way merge of two large histories (`src/merge.ts`) — where
 * waiting it out would hold the process that also serves every push.
 */
export async function gitAsyncWithin(
  args: readonly string[],
  timeoutMs: number,
  opts: GitOptions = {},
  signal?: AbortSignal,
): Promise<GitResult & { timedOut: boolean }> {
  // Nobody is waiting: do not start git only to kill it.
  if (signal?.aborted) return { status: 1, stdout: '', stderr: '', timedOut: true }
  const child = Bun.spawn(['git', ...argv(args, opts)], {
    env: childEnv(opts),
    stdin: opts.input === undefined ? 'ignore' : new TextEncoder().encode(opts.input),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  let timedOut = false
  let stop: () => void = () => undefined
  const stopped = new Promise<null>((resolve) => {
    stop = () => resolve(null)
  })
  // The deadline, or the caller no longer waiting (`signal`): either way git
  // is killed and the answer is the one a timeout gives. The answer does not
  // wait for the pipes to close: a process git started (a pager, a hook, an
  // alias) can outlive it holding them open, and the caller has stopped caring.
  const giveUp = () => {
    timedOut = true
    child.kill('SIGKILL')
    stop()
  }
  const timer = setTimeout(giveUp, Math.max(1, timeoutMs))
  signal?.addEventListener('abort', giveUp, { once: true })
  try {
    const finished = Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    finished.catch(() => undefined)
    const done = await Promise.race([finished, stopped])
    if (done === null) return { status: 1, stdout: '', stderr: '', timedOut: true }
    const [stdout, stderr, status] = done
    return { status: timedOut ? 1 : status, stdout, stderr, timedOut }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', giveUp)
  }
}

/**
 * `git` without blocking the event loop, for the one caller that runs git on
 * the request path of a process also serving pushes: an admin seed
 * (`src/admin.ts`), whose push runs the hooks and their network round trips.
 * Same environment and argv rules as `git`; `input` is written to stdin.
 */
export async function gitAsync(args: readonly string[], opts: GitOptions = {}): Promise<GitResult> {
  const child = Bun.spawn(['git', ...argv(args, opts)], {
    env: childEnv(opts),
    stdin: opts.input === undefined ? 'ignore' : new TextEncoder().encode(opts.input),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { status, stdout, stderr }
}
