/**
 * What a detached child logs reaches the server's log.
 *
 * The property: a webhook that is given up on, or dropped because its push's
 * delivery budget was spent, is something an operator can see. Shown with the
 * real announcer, spawned the way `post-receive` spawns it, against a receiver
 * that is down.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { DETACHED_LOG_ENV, detachedStdio, forwardDetachedLog } from './detached-log'

let dir: string
let file: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'walgit-detached-'))
  file = path.join(dir, 'detached.log')
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('forwardDetachedLog', () => {
  test('whole lines are forwarded once, and a partial line waits for its end', () => {
    const lines: string[] = []
    const log = forwardDetachedLog(file, { write: (line) => lines.push(line), intervalMs: 60_000 })
    try {
      // No file yet: nothing to say, and no error.
      log.drain()
      fs.appendFileSync(file, 'walgit: one\nwalgit: tw')
      log.drain()
      expect(lines).toEqual(['walgit: one'])
      fs.appendFileSync(file, 'o\n\nwalgit: three\n')
      log.drain()
      log.drain()
      expect(lines).toEqual(['walgit: one', 'walgit: two', 'walgit: three'])
    } finally {
      log.stop()
    }
  })

  test('a file emptied underneath it is read again from the top', () => {
    const lines: string[] = []
    const log = forwardDetachedLog(file, { write: (line) => lines.push(line), intervalMs: 60_000 })
    try {
      fs.appendFileSync(file, 'walgit: before\n')
      log.drain()
      fs.truncateSync(file, 0)
      fs.appendFileSync(file, 'walgit: after\n')
      log.drain()
      expect(lines).toEqual(['walgit: before', 'walgit: after'])
    } finally {
      log.stop()
    }
  })

  test('a file that has grown large is emptied once it has been read', () => {
    const lines: string[] = []
    const log = forwardDetachedLog(file, { write: (line) => lines.push(line), intervalMs: 60_000 })
    try {
      const line = `walgit: ${'x'.repeat(1000)}\n`
      fs.appendFileSync(file, line.repeat(1100))
      for (let i = 0; i < 10; i++) log.drain()
      expect(lines.length).toBe(1100)
      expect(fs.statSync(file).size).toBe(0)
      fs.appendFileSync(file, 'walgit: next\n')
      log.drain()
      expect(lines.at(-1)).toBe('walgit: next')
    } finally {
      log.stop()
    }
  })
})

describe('detachedStdio', () => {
  test('with no file named, the streams are closed as they always were', () => {
    expect(detachedStdio({}).stdio).toEqual(['ignore', 'ignore', 'ignore'])
  })

  test('a file that cannot be opened does not stop the child', () => {
    const made = detachedStdio({ [DETACHED_LOG_ENV]: path.join(dir, 'no-such-folder', 'x.log') })
    expect(made.stdio).toEqual(['ignore', 'ignore', 'ignore'])
    made.close()
  })
})

describe('a webhook that is not delivered is something an operator can see', () => {
  test("the announcer's lines about a spent budget and an event given up on reach the log", async () => {
    // A receiver that is always down.
    let attempts = 0
    const receiver = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        attempts += 1
        return new Response('', { status: 503 })
      },
    })
    const lines: string[] = []
    const log = forwardDetachedLog(file, { write: (line) => lines.push(line), intervalMs: 50 })
    try {
      // Twelve refs, so more events than deliver at once: the first lane's
      // events are given up on when the budget is spent, and the ones behind
      // them are dropped unattempted.
      const changes = Array.from({ length: 12 }, (_, n) => ({
        ref: `refs/tags/v${n}`,
        old: '0'.repeat(40),
        new: String(n % 10).repeat(40),
      }))
      const payload = path.join(dir, 'payload.json')
      fs.writeFileSync(payload, JSON.stringify({ repo: 'alpha', changes, merged: {} }))

      const env = {
        ...process.env,
        [DETACHED_LOG_ENV]: file,
        WALGIT_WEBHOOK_URL: `http://127.0.0.1:${receiver.port}/hook`,
        WALGIT_WEBHOOK_SECRET: 'webhook-secret',
        // One second for the whole push: spent before the first backoff ends.
        WALGIT_WEBHOOK_BUDGET_SECONDS: '1',
      }
      delete (env as Record<string, string | undefined>).WALGIT_EVENTS_URL
      // Spawned exactly as `post-receive` spawns it (`spawnAnnounce`).
      const out = detachedStdio(env)
      const child = spawn(
        process.execPath,
        [path.join(import.meta.dir, 'announce-main.ts'), payload],
        {
          detached: true,
          stdio: out.stdio,
          env,
        },
      )
      out.close()
      await new Promise<void>((resolve) => child.on('exit', () => resolve()))
      log.drain()

      expect(attempts).toBeGreaterThan(0)
      const about = lines.filter((line) => line.startsWith('walgit: webhook '))
      // Every event is accounted for by a line, and each says what became of it.
      expect(about.length).toBe(12)
      expect(about.some((line) => line.includes('delivery budget'))).toBe(true)
      for (const line of about) expect(line).toMatch(/giving up|dropped/)
      // Never the secret or the URL.
      expect(lines.join('\n')).not.toContain('webhook-secret')
      expect(lines.join('\n')).not.toContain(String(receiver.port))
    } finally {
      log.stop()
      receiver.stop(true)
    }
  }, 30_000)
})
