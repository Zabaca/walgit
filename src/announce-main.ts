#!/usr/bin/env bun
/**
 * The detached ref-event announcer.
 *
 * A separate process, spawned and disowned by `post-receive`, for the same
 * reason `compact-main.ts` is: `post-receive` holds the client's connection
 * open until it exits, so anything awaited in there lands as push latency. An
 * announcement is a network call to the fan-out, and a fan-out that is slow or
 * unreachable would otherwise cost the pusher up to the announce timeout — on
 * the one path this project promises to keep fast, for a feature whose entire
 * purpose is to stop clients spending time on staleness.
 *
 * Failures are logged and swallowed, and the stream's announcement is not
 * retried: the push is already durable and `index.json` already carries the
 * refs this would have announced, so a subscriber's next handshake reads the
 * truth from there regardless. A dropped announcement costs one subscriber one
 * push of freshness, never correctness.
 *
 * The push webhook is the exception, because a receiver behind a URL has no
 * handshake to catch up through: its delivery is retried with backoff here
 * (shared/webhook.ts), in this process, which nobody is waiting on.
 */

import * as fs from 'node:fs'

import { publish, publishConfigFromEnv } from './announce'
import type { RefChange } from '../shared/wal-index'

/**
 * Where the push path left the payload: a JSON file `{ repo, changes, merged }`,
 * named on the command line (`spawnAnnounce` in `hook-main.ts`). A file rather
 * than an argument because one argument cannot exceed 128 KiB on Linux, and a
 * push that moves many refs does. `merged` is what each moved branch merged
 * (docs/adr/0018), computed where the Cache is; empty on a deployment not
 * taking Proposals.
 */
const payloadFile = process.argv[2]

async function main(): Promise<void> {
  if (!payloadFile) throw new Error('usage: announce-main <payload-file>')
  // Read, then deleted at once: it is a hand-off, not a record, and a crash
  // after this line must not leave a repository's ref moves in a temp
  // directory.
  let raw: string
  try {
    raw = fs.readFileSync(payloadFile, 'utf8')
  } finally {
    fs.rmSync(payloadFile, { force: true })
  }
  const { repo, changes, merged } = JSON.parse(raw) as {
    repo: string
    changes: RefChange[]
    merged?: Record<string, string[]>
  }
  if (!repo || !Array.isArray(changes)) throw new Error('announce payload is malformed')
  const config = publishConfigFromEnv()
  // Not an error: the environment can change between the spawn and the start,
  // and a deployment with neither the stream nor the webhook configured simply
  // has nothing to tell.
  if (!config) return
  // The stream and the push webhook (shared/webhook.ts) together. The
  // webhook's retries are why this process can outlive the push by seconds,
  // and why that costs the pusher nothing: nobody is waiting on it.
  await publish(config, repo, changes, merged ?? {})
}

main().catch((err) => {
  process.stderr.write(`walgit: ref-event announce failed: ${(err as Error).message}\n`)
})
