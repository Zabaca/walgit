/**
 * Revoking a repository's scoped tokens (`shared/token-revocation.ts`,
 * docs/adr/0021).
 *
 * The container's router with the real admin operations over an in-memory
 * store: the revoke endpoint writes `tokens_valid_since` into the Index, and
 * every repository surface a scoped token reaches — clone and push (smart
 * HTTP), the web view (the browse route the pages are rendered from) and
 * provenance (which the MCP tools read through) — refuses a token issued
 * before it. The edge and the event fan-out call `revocationOf`, tested at the
 * bottom against the same store.
 */
import { describe, expect, test } from 'bun:test'

import { capabilitiesFrom } from '../shared/capabilities'
import { parseAnnounce } from '../shared/events'
import { indexKey } from '../shared/keys'
import { BROWSE_PATH, PROVENANCE_PATH } from '../shared/protocol'
import {
  base64UrlEncode,
  mintScopedToken,
  SCOPED_TOKEN_LIFETIME_CEILING_SECONDS,
  scopedTokenMaxLifetime,
  verifyScopedToken,
  type ScopedClaims,
} from '../shared/scoped-token'
import { MemoryStore } from '../shared/store'
import { revocationOf, TokenRevocationReader, tokenRevoked } from '../shared/token-revocation'
import { emptyIndex, loadIndex, writeRevocationFloor } from '../shared/wal-index'
import { createAdminOps, parseRevoke } from './admin'
import { deleteRepo, pruneRevocationFloors, REVOCATION_FLOOR_KEPT_MS } from './delete-repo'
import { liftExpiry } from './push'
import { createHttpHandler, type BrowseReads } from './http'
import { commitIndex } from './wal-index'

const ADMIN = 'admin-token'
const START_MS = Date.UTC(2026, 10, 11, 12, 0, 0)

const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
  'sign',
  'verify',
])) as CryptoKeyPair
const PUBLIC_KEY = base64UrlEncode(
  new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)),
)

const browse: BrowseReads = {
  readIndex: async () => ({ refs: { 'refs/heads/main': 'a'.repeat(40) }, lastPush: null }),
  listTree: async () => [{ name: 'README.md', kind: 'blob', oid: '2'.repeat(40), size: 6 }],
  statBlob: async () => ({ oid: '2'.repeat(40), size: 6 }),
  readBlob: async () => new TextEncoder().encode('hello\n'),
  listCommits: async () => [],
}

/** Every repository surface a scoped token reaches in the container. */
const surfaces = (repo: string): [string, string][] => [
  [`/${repo}.git/info/refs?service=git-upload-pack`, 'GET'],
  [`/${repo}.git/git-upload-pack`, 'POST'],
  [`/${repo}.git/info/refs?service=git-receive-pack`, 'GET'],
  [`/${repo}.git/git-receive-pack`, 'POST'],
  [`${PROVENANCE_PATH}?repo=${repo}`, 'GET'],
  [`${BROWSE_PATH}?repo=${repo}&op=refs`, 'GET'],
  [`${BROWSE_PATH}?repo=${repo}&op=tree&ref=refs/heads/main`, 'GET'],
]

async function deployment() {
  const store = new MemoryStore()
  for (const repo of ['alpha', 'beta']) {
    const made = await commitIndex(store, emptyIndex(repo), null)
    if (!made.ok) throw new Error('seed index')
  }
  // One clock for the token checks and the admin's "now", moved by the test.
  let nowMs = START_MS
  const announced: { repo: string; since: string }[] = []
  const reader = new TokenRevocationReader()
  const handler = createHttpHandler({
    reposDir: '/srv/repos',
    tokens: [ADMIN],
    public: false,
    capabilities: capabilitiesFrom({ WALGIT_WEB: '1', WALGIT_ADMIN: '1' }),
    scopedTokenKeys: PUBLIC_KEY,
    tokenNow: () => nowMs,
    tokensValidSince: (repoId) => reader.validSince(store, repoId),
    ensureRepo: (repo) => repo,
    runBackend: async () => new Response('backend ran'),
    readProvenance: async () => ({ provenance: {} }),
    browse,
    admin: createAdminOps({
      store,
      ensureRepo: (repo) => repo,
      syncRepo: async () => undefined,
      graceMs: 60_000,
      now: () => new Date(nowMs),
      announceRevoked: async (repo, since) => {
        announced.push({ repo, since })
        return true
      },
    }),
  })
  const ask = (path: string, credential: string | null, method = 'GET', body?: string) =>
    handler(
      new Request(`https://walgit.test${path}`, {
        method,
        headers: {
          ...(credential ? { authorization: `Bearer ${credential}` } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body }),
      }),
    )
  const token = (over: Partial<ScopedClaims> = {}) =>
    mintScopedToken(pair.privateKey, {
      repo: 'alpha',
      mode: 'write',
      iat: Math.floor(nowMs / 1000),
      exp: Math.floor(nowMs / 1000) + 3600,
      ...over,
    })
  return {
    store,
    ask,
    token,
    announced,
    advance: (ms: number) => {
      nowMs += ms
    },
    revoke: (repo: string, body?: string, credential: string | null = ADMIN) =>
      ask(`/_walgit/admin/repos/${repo}/revoke-tokens`, credential, 'POST', body),
  }
}

describe('revoking alpha', () => {
  test('refuses a token issued before it, 401, on every surface', async () => {
    const d = await deployment()
    const before = await d.token()
    for (const [path, method] of surfaces('alpha')) {
      expect({ path, status: (await d.ask(path, before, method)).status }).toEqual({
        path,
        status: 200,
      })
    }
    d.advance(5_000)
    const revoked = await d.revoke('alpha')
    expect(revoked.status).toBe(200)
    expect(await revoked.json()).toEqual({
      repo: 'alpha',
      tokensValidSince: new Date(START_MS + 5_000).toISOString(),
      announced: true,
    })
    for (const [path, method] of surfaces('alpha')) {
      const res = await d.ask(path, before, method)
      expect({ path, status: res.status }).toEqual({ path, status: 401 })
      expect(res.headers.get('www-authenticate')).toContain('Basic')
      expect(await res.text()).toContain('revoked')
    }
  })

  test('a token issued after it works', async () => {
    const d = await deployment()
    d.advance(5_000)
    await d.revoke('alpha')
    d.advance(1_000)
    const after = await d.token()
    for (const [path, method] of surfaces('alpha')) {
      expect({ path, status: (await d.ask(path, after, method)).status }).toEqual({
        path,
        status: 200,
      })
    }
  })

  test("leaves beta's tokens alone", async () => {
    const d = await deployment()
    const beta = await d.token({ repo: 'beta' })
    d.advance(5_000)
    await d.revoke('alpha')
    for (const [path, method] of surfaces('beta')) {
      expect({ path, status: (await d.ask(path, beta, method)).status }).toEqual({
        path,
        status: 200,
      })
    }
  })

  test('leaves the admin credential alone', async () => {
    const d = await deployment()
    d.advance(5_000)
    await d.revoke('alpha')
    for (const [path, method] of surfaces('alpha')) {
      expect({ path, status: (await d.ask(path, ADMIN, method)).status }).toEqual({
        path,
        status: 200,
      })
    }
  })

  test('is announced so held event sockets close', async () => {
    const d = await deployment()
    d.advance(5_000)
    await d.revoke('alpha')
    expect(d.announced).toEqual([
      { repo: 'alpha', since: new Date(START_MS + 5_000).toISOString() },
    ])
  })
})

describe('the revoke endpoint', () => {
  test('a scoped token cannot call it — even a write token for that repository', async () => {
    const d = await deployment()
    const res = await d.revoke('alpha', undefined, await d.token())
    expect(res.status).toBe(403)
    expect((await loadIndex(d.store, 'alpha')).index.tokens_valid_since).toBeUndefined()
  })

  test('no credential is a 401, and a wrong one too', async () => {
    const d = await deployment()
    expect((await d.revoke('alpha', undefined, null)).status).toBe(401)
    expect((await d.revoke('alpha', undefined, 'nope')).status).toBe(401)
  })

  test('takes a supplied time no later than now, and refuses a later one', async () => {
    const d = await deployment()
    const earlier = new Date(START_MS - 60_000).toISOString()
    const res = await d.revoke('alpha', JSON.stringify({ since: earlier }))
    expect(res.status).toBe(200)
    expect((await res.json()).tokensValidSince).toBe(earlier)
    const later = new Date(START_MS + 120_000).toISOString()
    expect((await d.revoke('alpha', JSON.stringify({ since: later }))).status).toBe(400)
    expect((await d.revoke('alpha', JSON.stringify({ since: 'yesterday' }))).status).toBe(400)
    // Not ISO, though `Date.parse` would take it.
    expect((await d.revoke('alpha', JSON.stringify({ since: 'Nov 11 2026' }))).status).toBe(400)
    expect((await d.revoke('alpha', 'not json')).status).toBe(400)
  })

  test('a since slightly ahead of this clock means now', async () => {
    const d = await deployment()
    const ahead = new Date(START_MS + 2_000).toISOString()
    const res = await d.revoke('alpha', JSON.stringify({ since: ahead }))
    expect(res.status).toBe(200)
    expect((await res.json()).tokensValidSince).toBe(new Date(START_MS).toISOString())
  })

  test('never moves backwards', async () => {
    const d = await deployment()
    await d.revoke('alpha')
    const res = await d.revoke(
      'alpha',
      JSON.stringify({ since: new Date(START_MS - 60_000).toISOString() }),
    )
    expect((await res.json()).tokensValidSince).toBe(new Date(START_MS).toISOString())
  })

  test('is a 404 for a name with no repository, and creates nothing', async () => {
    const d = await deployment()
    expect((await d.revoke('gamma')).status).toBe(404)
    expect(await d.store.get(indexKey('gamma'))).toBeNull()
  })

  test('usage shows tokensValidSince', async () => {
    const d = await deployment()
    const read = async () =>
      (await (await d.ask('/_walgit/admin/repos/alpha/usage', ADMIN)).json()) as {
        tokensValidSince: string | null
      }
    expect((await read()).tokensValidSince).toBeNull()
    await d.revoke('alpha')
    expect((await read()).tokensValidSince).toBe(new Date(START_MS).toISOString())
  })
})

describe('parseRevoke', () => {
  test('empty is now', () => {
    expect(parseRevoke('')).toEqual({ ok: true, since: null })
    expect(parseRevoke('{}')).toEqual({ ok: true, since: null })
  })
  test('refuses a non-string since', () => {
    expect(parseRevoke('{"since": 5}').ok).toBe(false)
    expect(parseRevoke('[]').ok).toBe(false)
  })
})

describe('tokenRevoked', () => {
  test('earlier than since is revoked; at or after is not', () => {
    const since = new Date(START_MS).toISOString()
    expect(tokenRevoked(START_MS / 1000 - 1, since)).toBe(true)
    expect(tokenRevoked(START_MS / 1000, since)).toBe(false)
    expect(tokenRevoked(START_MS / 1000 + 1, since)).toBe(false)
    expect(tokenRevoked(0, null)).toBe(false)
  })
  test('a token minted in the revocation second, but before it, is refused', () => {
    const since = new Date(START_MS + 500).toISOString()
    expect(tokenRevoked(START_MS / 1000, since)).toBe(true)
  })
  test('an instant that does not parse fails closed', () => {
    expect(tokenRevoked(START_MS / 1000, 'garbage')).toBe(true)
  })
})

describe('revocationOf — what the edge and the event fan-out ask', () => {
  const claims = { repo: 'alpha', iat: START_MS / 1000 }

  test('sees a revocation on the very next read, through the etag memo', async () => {
    const store = new MemoryStore()
    await commitIndex(store, emptyIndex('alpha'), null)
    const reader = new TokenRevocationReader()
    expect(await revocationOf(claims, store, reader)).toEqual({ kind: 'valid' })
    // Unchanged: answered from the memo after a not-modified.
    expect(await revocationOf(claims, store, reader)).toEqual({ kind: 'valid' })
    const { index, etag } = await loadIndex(store, 'alpha')
    const since = new Date(START_MS + 1_000).toISOString()
    await commitIndex(store, { ...index, tokens_valid_since: since }, etag)
    expect(await revocationOf(claims, store, reader)).toEqual({ kind: 'revoked', since })
  })

  test('a repository with no Index revokes nothing', async () => {
    const reader = new TokenRevocationReader()
    expect(await revocationOf(claims, new MemoryStore(), reader)).toEqual({ kind: 'valid' })
  })

  test('no store, or a store that fails, is unknown — never valid', async () => {
    const reader = new TokenRevocationReader()
    expect((await revocationOf(claims, null, reader)).kind).toBe('unknown')
    const broken = new MemoryStore()
    broken.get = async () => {
      throw new Error('bucket down')
    }
    expect((await revocationOf(claims, broken, reader)).kind).toBe('unknown')
  })
})

describe('the tokensRevoked announcement', () => {
  test('parses, and defaults to empty', () => {
    const since = new Date(START_MS).toISOString()
    const parsed = parseAnnounce({ events: [], tokensRevoked: [{ repo: 'alpha', since }] })
    expect(parsed.ok && parsed.value.tokensRevoked).toEqual([{ repo: 'alpha', since }])
    const bare = parseAnnounce({ events: [] })
    expect(bare.ok && bare.value.tokensRevoked).toEqual([])
  })

  test('refuses a bad name or instant', () => {
    expect(parseAnnounce({ events: [], tokensRevoked: [{ repo: '../x', since: 'x' }] }).ok).toBe(
      false,
    )
    expect(parseAnnounce({ events: [], tokensRevoked: [{ repo: 'alpha', since: 'x' }] }).ok).toBe(
      false,
    )
    expect(parseAnnounce({ events: [], tokensRevoked: 'alpha' }).ok).toBe(false)
  })
})

describe('deleting a repository ends its tokens, and the end outlives the repository', () => {
  const ago = (ms: number) => Math.floor((START_MS - ms) / 1000)

  test('a tombstoned repository refuses every scoped token, even one issued after', async () => {
    const d = await deployment()
    const before = await d.token()
    expect((await d.ask('/alpha.git/info/refs?service=git-upload-pack', before)).status).toBe(200)

    const deleted = await d.ask('/_walgit/admin/repos/alpha', ADMIN, 'DELETE')
    expect(((await deleted.json()) as { status: string }).status).toBe('tombstoned')

    d.advance(2_000)
    const after = await d.token()
    for (const credential of [before, after]) {
      const res = await d.ask('/alpha.git/info/refs?service=git-upload-pack', credential)
      expect(res.status).toBe(401)
      expect(await res.text()).toContain('is being deleted')
    }
    // The admin credential is not a scoped token and is unaffected.
    expect((await d.ask('/_walgit/admin/repos/alpha/usage', ADMIN)).status).toBe(200)
    // Another repository's tokens are unaffected.
    const beta = await d.token({ repo: 'beta' })
    expect((await d.ask('/beta.git/info/refs?service=git-upload-pack', beta)).status).toBe(200)
  })

  test('the revocation floor is kept past collection and a new repository of that name starts from it', async () => {
    const d = await deployment()
    const leaked = await d.token()

    expect((await d.revoke('alpha')).status).toBe(200)
    expect((await d.ask('/_walgit/admin/repos/alpha', ADMIN, 'DELETE')).status).toBe(200)
    // Past the grace: collected, Index gone.
    d.advance(120_000)
    const collected = await d.ask('/_walgit/admin/repos/alpha', ADMIN, 'DELETE')
    expect(((await collected.json()) as { status: string }).status).toBe('collected')
    expect((await d.ask('/_walgit/admin/repos/alpha/usage', ADMIN)).status).toBe(404)

    // The floor is a separate object, outside repos/, and survived.
    const floor = await d.store.get('walgit/revocations/alpha.json')
    expect(floor).not.toBeNull()

    // The name is created again.
    d.advance(1_000)
    expect((await d.ask('/_walgit/admin/repos/alpha', ADMIN, 'POST')).status).toBe(201)
    const { index } = await loadIndex(d.store, 'alpha')
    expect(Date.parse(index.tokens_valid_since ?? '')).toBeGreaterThanOrEqual(START_MS + 120_000)

    // The token issued before the deletion is still refused; one issued now works.
    const res = await d.ask('/alpha.git/info/refs?service=git-upload-pack', leaked)
    expect(res.status).toBe(401)
    d.advance(2_000)
    const fresh = await d.token()
    expect((await d.ask('/alpha.git/info/refs?service=git-upload-pack', fresh)).status).toBe(200)
  })

  test('a repository that was deleted without ever being revoked leaves a floor too', async () => {
    const d = await deployment()
    const old = await d.token({ iat: ago(10_000) })
    expect((await d.ask('/_walgit/admin/repos/alpha', ADMIN, 'DELETE')).status).toBe(200)
    d.advance(120_000)
    await d.ask('/_walgit/admin/repos/alpha', ADMIN, 'DELETE')
    expect(await d.store.get('walgit/revocations/alpha.json')).not.toBeNull()
    // Even before the name exists again, an old token is refused (401), not a 404 that invites a retry.
    const res = await d.ask('/alpha.git/info/refs?service=git-upload-pack', old)
    expect(res.status).toBe(401)
  })

  test('an expiry mark is not a deletion: its tokens stay good until the collection claims it', async () => {
    // Expiry asks "is anyone still using this?" and a push lifts the mark. A
    // tenant holding only a scoped token must be able to make that push.
    const d = await deployment()
    const held = await d.token()
    const marked = await deleteRepo(d.store, 'alpha', {
      now: () => new Date(START_MS + 1_000),
      graceMs: 60_000,
      dryRun: false,
      by: 'expiry',
    })
    expect(marked.status).toBe('tombstoned')
    const { index } = await loadIndex(d.store, 'alpha')
    expect(index.deletion?.by).toBe('expiry')
    expect(index.tokens_valid_since).toBeUndefined()
    d.advance(2_000)
    for (const [path, method] of surfaces('alpha')) {
      expect({ path, status: (await d.ask(path, held, method)).status }).toEqual({
        path,
        status: 200,
      })
    }

    // Once the collection has claimed it no push is accepted, and no token is.
    const claimed = await commitIndex(
      d.store,
      {
        ...index,
        deletion: { ...index.deletion!, collecting_at: new Date(START_MS).toISOString() },
      },
      (await loadIndex(d.store, 'alpha')).etag,
    )
    expect(claimed.ok).toBe(true)
    const res = await d.ask('/alpha.git/info/refs?service=git-upload-pack', held)
    expect(res.status).toBe(401)
  })

  test('an expired repository leaves a floor when it is collected, as a deleted one does', async () => {
    const d = await deployment()
    const old = await d.token()
    await deleteRepo(d.store, 'alpha', {
      now: () => new Date(START_MS + 1_000),
      graceMs: 60_000,
      dryRun: false,
      by: 'expiry',
    })
    const collected = await deleteRepo(d.store, 'alpha', {
      now: () => new Date(START_MS + 120_000),
      graceMs: 60_000,
      dryRun: false,
      by: 'expiry',
    })
    expect(collected.status).toBe('collected')
    expect(await d.store.get('walgit/revocations/alpha.json')).not.toBeNull()
    // The name is free again; whoever takes it does not inherit the old token.
    d.advance(121_000)
    expect((await d.ask('/_walgit/admin/repos/alpha', ADMIN, 'POST')).status).toBe(201)
    expect((await d.ask('/alpha.git/info/refs?service=git-upload-pack', old)).status).toBe(401)
    d.advance(2_000)
    const fresh = await d.token()
    expect((await d.ask('/alpha.git/info/refs?service=git-upload-pack', fresh)).status).toBe(200)
  })

  test('an unreadable floor refuses rather than forgetting it', async () => {
    const store = new MemoryStore()
    await store.put('walgit/revocations/alpha.json', new TextEncoder().encode('not json'))
    const reader = new TokenRevocationReader()
    const verdict = await revocationOf({ repo: 'alpha', iat: START_MS / 1000 }, store, reader)
    expect(verdict.kind).toBe('unknown')
  })

  test('a store that fails is "unknown" without the store\'s own words', async () => {
    const store = new MemoryStore()
    store.get = async () => {
      throw new Error('GET https://account.r2.example/tenants-bucket/repos/alpha/index.json: 500')
    }
    const verdict = await revocationOf(
      { repo: 'alpha', iat: START_MS / 1000 },
      store,
      new TokenRevocationReader(),
    )
    expect(verdict.kind).toBe('unknown')
    expect(JSON.stringify(verdict)).not.toContain('r2.example')
  })
})

describe("an operator's delete wins over a mark the expiry sweep left", () => {
  test('the mark is replaced, the tokens end at once, and a push no longer lifts it', async () => {
    const d = await deployment()
    const held = await d.token()
    // The sweep marks the repository idle. Its tokens still work, so a push
    // could lift the mark: that is the sweep's own rule, and it stays.
    await deleteRepo(d.store, 'alpha', {
      now: () => new Date(START_MS + 1_000),
      graceMs: 3_600_000,
      dryRun: false,
      by: 'expiry',
    })
    d.advance(2_000)
    expect((await d.ask('/alpha.git/info/refs?service=git-upload-pack', held)).status).toBe(200)
    const swept = (await loadIndex(d.store, 'alpha')).index
    expect(liftExpiry(swept).deletion).toBeUndefined()

    // Then an operator deletes it.
    const res = await d.ask('/_walgit/admin/repos/alpha', ADMIN, 'DELETE')
    expect(res.status).toBe(200)
    expect(((await res.json()) as { status: string }).status).toBe('tombstoned')

    const { index } = await loadIndex(d.store, 'alpha')
    // The operator's mark, on the operator's clock (a minute here, not the
    // sweep's hour), and one a push does not lift.
    expect(index.deletion?.by).toBeUndefined()
    expect(Date.parse(index.deletion!.collect_after)).toBe(START_MS + 2_000 + 60_000)
    expect(liftExpiry(index).deletion).toEqual(index.deletion)
    expect(index.tokens_valid_since).toBe(new Date(START_MS + 2_000).toISOString())
    // The old token is refused everywhere, so it cannot make that push at all.
    for (const [path, method] of surfaces('alpha')) {
      expect({ path, status: (await d.ask(path, held, method)).status }).toEqual({
        path,
        status: 401,
      })
    }

    // Asked again, the operator's deadline stands; it does not restart.
    d.advance(10_000)
    await d.ask('/_walgit/admin/repos/alpha', ADMIN, 'DELETE')
    expect((await loadIndex(d.store, 'alpha')).index.deletion?.collect_after).toBe(
      index.deletion!.collect_after,
    )
  })

  test('the sweep does not take an operator mark back, and a claimed collection is left to finish', async () => {
    const d = await deployment()
    await d.ask('/_walgit/admin/repos/alpha', ADMIN, 'DELETE')
    const operators = (await loadIndex(d.store, 'alpha')).index.deletion
    const again = await deleteRepo(d.store, 'alpha', {
      now: () => new Date(START_MS + 5_000),
      graceMs: 3_600_000,
      dryRun: false,
      by: 'expiry',
    })
    expect(again.status).toBe('retained')
    expect((await loadIndex(d.store, 'alpha')).index.deletion).toEqual(operators)

    // beta: marked by the sweep and already claimed for collection.
    await deleteRepo(d.store, 'beta', {
      now: () => new Date(START_MS),
      graceMs: 3_600_000,
      dryRun: false,
      by: 'expiry',
    })
    const loaded = await loadIndex(d.store, 'beta')
    const claimed = {
      ...loaded.index.deletion!,
      collecting_at: new Date(START_MS + 1_000).toISOString(),
    }
    expect(
      (await commitIndex(d.store, { ...loaded.index, deletion: claimed }, loaded.etag)).ok,
    ).toBe(true)
    await d.ask('/_walgit/admin/repos/beta', ADMIN, 'DELETE')
    expect((await loadIndex(d.store, 'beta')).index.deletion).toEqual(claimed)
  })
})

describe('revocation floors do not accumulate, and removing one never brings a token back', () => {
  const DAY = 24 * 60 * 60 * 1000
  const floorKey = (name: string) => `walgit/revocations/${name}.json`

  test('a floor is removed only once no token it refused can still be alive', async () => {
    const store = new MemoryStore()
    const now = new Date(START_MS)
    const at = (msAgo: number) => new Date(START_MS - msAgo).toISOString()
    await writeRevocationFloor(store, 'long-gone', at(REVOCATION_FLOOR_KEPT_MS + DAY))
    await writeRevocationFloor(store, 'just-inside', at(REVOCATION_FLOOR_KEPT_MS - DAY))
    await writeRevocationFloor(store, 'recent', at(DAY))
    // Old enough, but the name is a repository again: left alone, because a
    // collection of it could be writing this very floor.
    await writeRevocationFloor(store, 'reused', at(REVOCATION_FLOOR_KEPT_MS + DAY))
    expect((await commitIndex(store, emptyIndex('reused'), null)).ok).toBe(true)
    // Unreadable: never read as "no floor", so never removed.
    await store.put(floorKey('broken'), new TextEncoder().encode('not json'))

    const pruned = await pruneRevocationFloors(store, { now, maxReads: 100 })
    expect(pruned).toEqual(['long-gone'])
    expect(await store.get(floorKey('long-gone'))).toBeNull()
    for (const kept of ['just-inside', 'recent', 'reused', 'broken']) {
      expect({ kept, there: (await store.get(floorKey(kept))) !== null }).toEqual({
        kept,
        there: true,
      })
    }
  })

  test('each call reads a bounded number, and repeated calls reach them all', async () => {
    const store = new MemoryStore()
    const old = new Date(START_MS - REVOCATION_FLOOR_KEPT_MS - DAY).toISOString()
    for (let n = 0; n < 40; n++) await writeRevocationFloor(store, `gone-${n}`, old)
    let reads = 0
    const get = store.get.bind(store)
    store.get = async (key) => {
      if (key.startsWith('walgit/revocations/')) reads += 1
      return get(key)
    }
    const first = await pruneRevocationFloors(store, { now: new Date(START_MS), maxReads: 10 })
    expect(first.length).toBe(10)
    expect(reads).toBe(10)
    for (let i = 0; i < 20; i++) {
      await pruneRevocationFloors(store, { now: new Date(START_MS), maxReads: 10 })
    }
    expect(await store.list('walgit/revocations/')).toEqual([])
  })

  test('the lifetime setting cannot be raised past the ceiling the rule rests on', async () => {
    expect(scopedTokenMaxLifetime(String(10 * SCOPED_TOKEN_LIFETIME_CEILING_SECONDS))).toBe(
      SCOPED_TOKEN_LIFETIME_CEILING_SECONDS,
    )
    expect(scopedTokenMaxLifetime(undefined)).toBe(30 * 24 * 60 * 60)

    // The longest-lived token any configuration accepts, issued the second
    // before a floor: by the time the floor may be removed it has expired on
    // its own, so nothing is left for the floor to refuse.
    const floorMs = START_MS
    const iat = floorMs / 1000 - 1
    const longest = await mintScopedToken(pair.privateKey, {
      repo: 'alpha',
      mode: 'write',
      iat,
      exp: iat + SCOPED_TOKEN_LIFETIME_CEILING_SECONDS,
    })
    const keys = PUBLIC_KEY
    const cap = scopedTokenMaxLifetime(String(10 * SCOPED_TOKEN_LIFETIME_CEILING_SECONDS))
    expect((await verifyScopedToken(longest, keys, floorMs + DAY, cap)).ok).toBe(true)
    const whenRemovable = floorMs + REVOCATION_FLOOR_KEPT_MS
    expect(await verifyScopedToken(longest, keys, whenRemovable, cap)).toEqual({
      ok: false,
      reason: 'token has expired',
    })
    // One that claims a longer life is not accepted at any time.
    const longer = await mintScopedToken(pair.privateKey, {
      repo: 'alpha',
      mode: 'write',
      iat,
      exp: iat + SCOPED_TOKEN_LIFETIME_CEILING_SECONDS + 1,
    })
    expect((await verifyScopedToken(longer, keys, floorMs + DAY, cap)).ok).toBe(false)
  })

  test('a collection clears old floors as it writes its own', async () => {
    const d = await deployment()
    await writeRevocationFloor(
      d.store,
      'long-gone',
      new Date(START_MS - REVOCATION_FLOOR_KEPT_MS - DAY).toISOString(),
    )
    await d.ask('/_walgit/admin/repos/alpha', ADMIN, 'DELETE')
    d.advance(120_000)
    await d.ask('/_walgit/admin/repos/alpha', ADMIN, 'DELETE')
    expect(await d.store.get(floorKey('alpha'))).not.toBeNull()
    expect(await d.store.get(floorKey('long-gone'))).toBeNull()
  })
})
