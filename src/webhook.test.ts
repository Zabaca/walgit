/**
 * The push webhook's contract: what is sent, how it is signed, how a receiver
 * checks it, and when a delivery is tried again.
 */

import { describe, expect, test } from 'bun:test'
import { createHmac, timingSafeEqual } from 'node:crypto'

import { publish, publishConfigFromEnv } from './announce'
import { ZERO_OID } from '../shared/protocol'
import {
  EVENT_ID_HEADER,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  type WebhookEvent,
  deliverWebhook,
  deliverWebhooks,
  signWebhook,
  verifyWebhook,
  webhookConfigFromEnv,
  webhookEventsFromChanges,
} from '../shared/webhook'

const OLD = 'a'.repeat(40)
const NEW = 'b'.repeat(40)
const CONFIG = { url: 'https://receiver.example.com/hook', secret: 'hook-secret' }
const NOW = Date.UTC(2026, 10, 11, 12, 0, 0)

interface Seen {
  url: string
  headers: Record<string, string>
  body: string
}

/** A receiver answering each attempt with the next status in `statuses`. */
function receiver(statuses: number[]) {
  const seen: Seen[] = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.push({ url, headers: init.headers as Record<string, string>, body: init.body as string })
    return new Response('', { status: statuses[seen.length - 1] ?? 200 })
  }) as unknown as typeof fetch
  return { seen, fetchImpl }
}

const noSleep = { sleep: async () => {}, now: () => NOW, log: () => {} }

function event(): WebhookEvent {
  return webhookEventsFromChanges(
    'my-thing',
    [{ ref: 'refs/heads/main', oldOid: OLD, newOid: NEW }],
    {},
    NOW,
  )[0]!
}

describe('webhookConfigFromEnv', () => {
  test('off unless both halves are set', () => {
    expect(webhookConfigFromEnv({})).toBeNull()
    expect(webhookConfigFromEnv({ WALGIT_WEBHOOK_URL: 'https://x' })).toBeNull()
    expect(webhookConfigFromEnv({ WALGIT_WEBHOOK_SECRET: 's' })).toBeNull()
    expect(webhookConfigFromEnv({ WALGIT_WEBHOOK_URL: ' ', WALGIT_WEBHOOK_SECRET: 's' })).toBeNull()
    expect(
      webhookConfigFromEnv({ WALGIT_WEBHOOK_URL: 'https://x', WALGIT_WEBHOOK_SECRET: 's' }),
    ).toEqual({
      url: 'https://x',
      secret: 's',
    })
  })

  test('with neither the stream nor the webhook set, nothing is announced at all', () => {
    expect(publishConfigFromEnv({})).toBeNull()
    expect(
      publishConfigFromEnv({ WALGIT_WEBHOOK_URL: 'https://x', WALGIT_WEBHOOK_SECRET: 's' }),
    ).toEqual({ events: null, webhook: { url: 'https://x', secret: 's' } })
  })
})

describe('webhookEventsFromChanges', () => {
  test('carries the stream fields plus the previous sha, an id and a timestamp', () => {
    const [moved, created, deleted] = webhookEventsFromChanges(
      'my-thing',
      [
        { ref: 'refs/heads/main', oldOid: OLD, newOid: NEW },
        { ref: 'refs/heads/new', oldOid: ZERO_OID, newOid: NEW },
        { ref: 'refs/heads/gone', oldOid: OLD, newOid: ZERO_OID },
      ],
      { 'refs/heads/main': ['p1'] },
      NOW,
    )
    expect(moved).toMatchObject({
      repo: 'my-thing',
      ref: 'refs/heads/main',
      oldSha: OLD,
      sha: NEW,
      merged: ['p1'],
      timestamp: '2026-11-11T12:00:00.000Z',
    })
    expect(created).toMatchObject({ oldSha: null, sha: NEW })
    expect(created).not.toHaveProperty('merged')
    expect(deleted).toMatchObject({ oldSha: OLD, sha: null })
    expect(new Set([moved!.id, created!.id, deleted!.id]).size).toBe(3)
  })
})

describe('signature', () => {
  test("a receiver's check passes on what walgit sent, and fails on a tampered body", async () => {
    const { seen, fetchImpl } = receiver([200])
    expect(await deliverWebhook(CONFIG, event(), { fetchImpl, ...noSleep })).toBe(true)
    const [req] = seen
    const check = (body: string) =>
      verifyWebhook({
        secret: CONFIG.secret,
        body,
        signature: req!.headers[SIGNATURE_HEADER]!,
        timestamp: req!.headers[TIMESTAMP_HEADER]!,
        now: NOW,
      })
    expect(req!.url).toBe(CONFIG.url)
    expect(req!.headers[EVENT_ID_HEADER]).toBe(JSON.parse(req!.body).id)
    expect(req!.headers[SIGNATURE_HEADER]).toMatch(/^sha256=[0-9a-f]{64}$/)
    expect(await check(req!.body)).toBe(true)
    expect(await check(req!.body.replace(NEW, OLD))).toBe(false)
    expect(
      await verifyWebhook({
        secret: 'not-the-secret',
        body: req!.body,
        signature: req!.headers[SIGNATURE_HEADER]!,
        timestamp: req!.headers[TIMESTAMP_HEADER]!,
        now: NOW,
      }),
    ).toBe(false)
  })

  test('a replay outside the tolerance is refused, as is a missing header', async () => {
    const timestamp = String(NOW / 1000)
    const body = '{}'
    const signature = await signWebhook('s', timestamp, body)
    expect(await verifyWebhook({ secret: 's', body, signature, timestamp, now: NOW })).toBe(true)
    expect(
      await verifyWebhook({ secret: 's', body, signature, timestamp, now: NOW + 301_000 }),
    ).toBe(false)
    expect(await verifyWebhook({ secret: 's', body, signature: null, timestamp, now: NOW })).toBe(
      false,
    )
    expect(await verifyWebhook({ secret: 's', body, signature, timestamp: null, now: NOW })).toBe(
      false,
    )
  })

  test('the secret is never sent', async () => {
    const { seen, fetchImpl } = receiver([200])
    await deliverWebhook(CONFIG, event(), { fetchImpl, ...noSleep })
    expect(JSON.stringify(seen)).not.toContain(CONFIG.secret)
  })
})

describe('delivery', () => {
  test('a 5xx is retried with backoff until it is accepted, as the same event', async () => {
    const { seen, fetchImpl } = receiver([500, 503, 200])
    const waits: number[] = []
    const ok = await deliverWebhook(CONFIG, event(), {
      fetchImpl,
      ...noSleep,
      sleep: async (ms) => {
        waits.push(ms)
      },
    })
    expect(ok).toBe(true)
    expect(seen).toHaveLength(3)
    // Exponential, jittered ±25%.
    expect(waits[0]).toBeGreaterThanOrEqual(750)
    expect(waits[0]).toBeLessThanOrEqual(1_250)
    expect(waits[1]).toBeGreaterThanOrEqual(1_500)
    expect(waits[1]).toBeLessThanOrEqual(2_500)
    expect(new Set(seen.map((s) => s.body)).size).toBe(1)
  })

  test('retries are bounded, and giving up logs neither the secret nor throws', async () => {
    const { seen, fetchImpl } = receiver([500, 500, 500, 500, 500, 500, 500])
    const lines: string[] = []
    const ok = await deliverWebhook(CONFIG, event(), {
      fetchImpl,
      ...noSleep,
      log: (line) => lines.push(line),
    })
    expect(ok).toBe(false)
    expect(seen).toHaveLength(5)
    expect(lines.join('\n')).not.toContain(CONFIG.secret)
  })

  test('a network failure is retried too', async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      if (calls === 1) throw new TypeError('connection refused')
      return new Response('')
    }) as unknown as typeof fetch
    expect(await deliverWebhook(CONFIG, event(), { fetchImpl, ...noSleep })).toBe(true)
    expect(calls).toBe(2)
  })

  test('a redirect is neither followed nor repeated', async () => {
    let init: RequestInit | undefined
    const fetchImpl = (async (_url: string, i: RequestInit) => {
      init = i
      return new Response('', { status: 307, headers: { location: 'https://elsewhere.example' } })
    }) as unknown as typeof fetch
    expect(await deliverWebhook(CONFIG, event(), { fetchImpl, ...noSleep })).toBe(false)
    expect(init!.redirect).toBe('manual')
  })

  test('a 4xx refusal is not repeated', async () => {
    const { seen, fetchImpl } = receiver([401])
    expect(await deliverWebhook(CONFIG, event(), { fetchImpl, ...noSleep })).toBe(false)
    expect(seen).toHaveLength(1)
  })
})

describe('publish', () => {
  test('one push fires the stream and one webhook per moved ref', async () => {
    const urls: string[] = []
    const fetchImpl = (async (url: string) => {
      urls.push(url)
      return new Response('{"ok":true}')
    }) as unknown as typeof fetch
    await publish(
      { events: { url: 'https://walgit.example.com', token: 't' }, webhook: CONFIG },
      'my-thing',
      [
        { ref: 'refs/heads/main', oldOid: OLD, newOid: NEW },
        { ref: 'refs/heads/dev', oldOid: ZERO_OID, newOid: NEW },
      ],
      {},
      { fetchImpl, webhook: noSleep },
    )
    expect(urls.toSorted()).toEqual([
      CONFIG.url,
      CONFIG.url,
      'https://walgit.example.com/_walgit/announce',
    ])
  })
})

describe('what a receiver can rely on', () => {
  test('every event of one push carries the same push id, and each its own event id', () => {
    const events = webhookEventsFromChanges(
      'my-thing',
      [
        { ref: 'refs/heads/main', oldOid: OLD, newOid: NEW },
        { ref: 'refs/heads/dev', oldOid: ZERO_OID, newOid: NEW },
      ],
      {},
      NOW,
    )
    expect(new Set(events.map((e) => e.push)).size).toBe(1)
    expect(new Set(events.map((e) => e.id)).size).toBe(2)
    // A later push is a different push.
    const later = webhookEventsFromChanges(
      'my-thing',
      [{ ref: 'refs/heads/main', oldOid: NEW, newOid: OLD }],
      {},
      NOW + 1,
    )
    expect(later[0]!.push).not.toBe(events[0]!.push)
  })

  test("the README's node:crypto verifier accepts what walgit signs, and refuses a forgery", async () => {
    // The verifier a receiver is told to paste, run for real: a docs snippet
    // nothing executes is one nothing keeps true.
    function verify(secret: string, raw: string, headers: Headers, nowMs: number): boolean {
      const timestamp = headers.get('x-walgit-timestamp') ?? ''
      const signature = Buffer.from(headers.get('x-walgit-signature') ?? '')
      if (!/^\d+$/.test(timestamp) || Math.abs(nowMs / 1000 - Number(timestamp)) > 300) return false
      const expected = Buffer.from(
        `sha256=${createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex')}`,
      )
      return signature.length === expected.length && timingSafeEqual(signature, expected)
    }
    const { seen, fetchImpl } = receiver([200])
    await deliverWebhook(CONFIG, event(), { ...noSleep, fetchImpl })
    const sent = seen[0]!
    const headers = new Headers(sent.headers)
    expect(verify(CONFIG.secret, sent.body, headers, NOW)).toBe(true)
    expect(verify('wrong-secret', sent.body, headers, NOW)).toBe(false)
    expect(verify(CONFIG.secret, `${sent.body} `, headers, NOW)).toBe(false)
    // A replay of a captured request, an hour later, is refused.
    expect(verify(CONFIG.secret, sent.body, headers, NOW + 3_600_000)).toBe(false)
    // …and it is the same answer the WebCrypto verifier gives.
    expect(
      await verifyWebhook({
        secret: CONFIG.secret,
        body: sent.body,
        signature: headers.get('x-walgit-signature'),
        timestamp: headers.get('x-walgit-timestamp'),
        now: NOW,
      }),
    ).toBe(true)
  })
})

describe("a push's delivery budget", () => {
  test('past it, the events not yet attempted are dropped with a line each, and delivery stops', async () => {
    let clock = NOW
    const logged: string[] = []
    const { seen, fetchImpl } = receiver([500, 500, 500, 500, 500, 500, 500, 500, 500, 500])
    const events = webhookEventsFromChanges(
      'my-thing',
      Array.from({ length: 6 }, (_, n) => ({
        ref: `refs/heads/b${n}`,
        oldOid: OLD,
        newOid: NEW,
      })),
      {},
      NOW,
    )
    await deliverWebhooks(
      CONFIG,
      events,
      {
        fetchImpl,
        // Each backoff spends a little over a minute of a five-minute budget.
        sleep: async () => {
          clock += 61_000
        },
        now: () => clock,
        log: (line) => logged.push(line),
        totalBudgetMs: 5 * 60_000,
      },
      1,
    )
    // Not all six events got their five attempts: the budget ended it.
    expect(seen.length).toBeLessThan(6 * 5)
    expect(logged.some((line) => line.includes('delivery budget'))).toBe(true)
    // Every event is accounted for by a line: given up on, or dropped.
    for (const e of events) {
      expect(logged.some((line) => line.includes(e.id))).toBe(true)
    }
  })

  test('the budget is a setting, read with the rest of the webhook configuration', async () => {
    const base = { WALGIT_WEBHOOK_URL: 'https://x', WALGIT_WEBHOOK_SECRET: 's' }
    expect(webhookConfigFromEnv({ ...base, WALGIT_WEBHOOK_BUDGET_SECONDS: '30' })).toEqual({
      url: 'https://x',
      secret: 's',
      budgetMs: 30_000,
    })
    // Unset, zero and junk all leave the default in force.
    for (const raw of ['', '0', '-1', 'soon']) {
      expect(webhookConfigFromEnv({ ...base, WALGIT_WEBHOOK_BUDGET_SECONDS: raw })).toEqual({
        url: 'https://x',
        secret: 's',
      })
    }

    // A configured budget of two seconds admits the first retry (about one
    // second later) and not the second (about two seconds after that): no
    // attempt starts past the budget.
    let clock = NOW
    const logged: string[] = []
    const { seen, fetchImpl } = receiver([500, 500, 500, 500, 500])
    await deliverWebhooks({ ...CONFIG, budgetMs: 2_000 }, [event()], {
      fetchImpl,
      sleep: async (ms) => {
        clock += ms
      },
      now: () => clock,
      log: (line) => logged.push(line),
    })
    expect(seen.length).toBe(2)
    expect(clock - NOW).toBeLessThanOrEqual(2_000)
    expect(logged.some((line) => line.includes('delivery budget'))).toBe(true)
  })

  test('an ordinary push is untouched by it', async () => {
    const { seen, fetchImpl } = receiver([200, 200, 200])
    const events = webhookEventsFromChanges(
      'my-thing',
      [
        { ref: 'refs/heads/a', oldOid: OLD, newOid: NEW },
        { ref: 'refs/heads/b', oldOid: OLD, newOid: NEW },
        { ref: 'refs/heads/c', oldOid: OLD, newOid: NEW },
      ],
      {},
      NOW,
    )
    await deliverWebhooks(CONFIG, events, { ...noSleep, fetchImpl })
    expect(seen.length).toBe(3)
  })
})
