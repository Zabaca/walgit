/**
 * Where a detached child's log lines go, so an operator can read them.
 *
 * `post-receive` disowns two kinds of process (the announcer, which delivers
 * ref events and webhooks, and the compactor) so that nothing they do is push
 * latency. A disowned child cannot keep the hook's own stderr: that pipe is
 * the pusher's terminal, and holding it open would hold the push. So they were
 * spawned with every stream closed, and everything they said went nowhere: a
 * webhook given up on, a push's delivery budget spent, a compaction that
 * failed. The push is right to succeed regardless, but an operator has to be
 * able to find out.
 *
 * So the server names one file (`WALGIT_DETACHED_LOG`, set at boot and
 * inherited by the hooks), a detached child's stdout and stderr are appended
 * to it (`detachedStdio`), and the server reads what is new every few seconds
 * and writes it to its own log (`forwardDetachedLog`), which on a container is
 * the log an operator already reads. With the variable unset (the operator
 * CLI, a test that does not ask) the streams are closed, as before.
 */

import * as fs from 'node:fs'

/** The variable that names the file. Container-local: the server sets it. */
export const DETACHED_LOG_ENV = 'WALGIT_DETACHED_LOG'

/** Past this, a fully read file is emptied, so the log cannot grow without bound. */
const TRUNCATE_PAST_BYTES = 1024 * 1024

/** The most one pass reads, so a burst cannot hold the event loop or the memory. */
const READ_AT_MOST_BYTES = 256 * 1024

/**
 * The `stdio` for a detached child, and what to call once it is spawned.
 *
 * Appending, so many children share the file without overwriting each other
 * (a line is one write, far below what the kernel keeps whole). The spawner
 * closes its copy after the spawn; the child has its own.
 */
export function detachedStdio(env: Record<string, string | undefined> = process.env): {
  stdio: ['ignore', number | 'ignore', number | 'ignore']
  close: () => void
} {
  const file = env[DETACHED_LOG_ENV]
  if (!file) return { stdio: ['ignore', 'ignore', 'ignore'], close: () => undefined }
  try {
    const fd = fs.openSync(file, 'a', 0o600)
    return {
      stdio: ['ignore', fd, fd],
      close: () => {
        try {
          fs.closeSync(fd)
        } catch {
          // Already closed; nothing depends on it.
        }
      },
    }
  } catch {
    // A log that cannot be opened must not stop the child from running.
    return { stdio: ['ignore', 'ignore', 'ignore'], close: () => undefined }
  }
}

/**
 * Copy what detached children append to `file` into this process's log.
 *
 * Polled, not watched: file watching differs by platform and by filesystem,
 * and a few seconds' delay on a line nobody is waiting for costs nothing. Only
 * whole lines are written; a partial one waits for its newline. `drain` reads
 * once, now (the tests, and a shutdown that wants the last lines).
 */
export function forwardDetachedLog(
  file: string,
  options: { write?: (line: string) => void; intervalMs?: number } = {},
): { drain: () => void; stop: () => void } {
  const write = options.write ?? ((line: string) => console.error(line))
  let offset = 0
  let partial = ''
  const drain = () => {
    let size: number
    try {
      size = fs.statSync(file).size
    } catch {
      return
    }
    // Emptied by someone else: start again from the top.
    if (size < offset) offset = 0
    if (size === offset) return
    const length = Math.min(size - offset, READ_AT_MOST_BYTES)
    const buffer = Buffer.alloc(length)
    let fd: number | null = null
    let read = 0
    try {
      fd = fs.openSync(file, 'r')
      read = fs.readSync(fd, buffer, 0, length, offset)
    } catch {
      return
    } finally {
      if (fd !== null) fs.closeSync(fd)
    }
    offset += read
    const lines = (partial + buffer.subarray(0, read).toString('utf8')).split('\n')
    partial = lines.pop() ?? ''
    for (const line of lines) if (line.trim() !== '') write(line)
    // Everything read and nothing half written: empty it, so it stays small.
    // A line appended between the check and the truncate is lost; this is a
    // log, and the alternative is a file that grows for the container's life.
    if (offset >= TRUNCATE_PAST_BYTES && partial === '') {
      try {
        if (fs.statSync(file).size === offset) {
          fs.truncateSync(file, 0)
          offset = 0
        }
      } catch {
        // Left as it is; the next pass tries again.
      }
    }
  }
  const timer = setInterval(drain, options.intervalMs ?? 2000)
  // Never the reason the process stays alive.
  timer.unref()
  return {
    drain,
    stop: () => {
      clearInterval(timer)
      drain()
    },
  }
}
