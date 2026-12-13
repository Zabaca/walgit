/**
 * The ref-event protocol lives in `shared/`, because both halves speak it: the
 * Durable Object at the edge holds the subscriptions and the container's push
 * path produces the events. Every decision in it is pure, so it is tested here
 * with the rest of the suite rather than behind a Workers runtime — the same
 * arrangement as `landing.test.ts` and `container-env.test.ts`.
 */

import { describe, expect, test } from 'bun:test'
import { parseTokens } from '../shared/credentials'
import {
  admitSocket,
  authorizeAnnounce,
  authorizeSubscribe,
  encode,
  eventsFromChanges,
  handshake,
  MAX_REFS_PER_ENTRY,
  MAX_SOCKETS_PER_SOURCE,
  MAX_SOCKETS_TOTAL,
  MAX_WATCH_ENTRIES,
  parseAnnounce,
  parseWatch,
  socketLimitsFromEnv,
  socketSourceOf,
  watchCovers,
  watchedRepos,
} from '../shared/events'
import { ANNOUNCE_PATH, EVENTS_PATH, ZERO_OID } from '../shared/protocol'
import { base64UrlEncode, mintScopedToken, scopedAccessOf } from '../shared/scoped-token'
import { normalizeRepoId } from './repo'

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)

describe('authorizeSubscribe', () => {
  const tokens = ['read-token', 'rotating-token']

  test('takes exactly what a read takes — bearer or git basic', () => {
    expect(
      authorizeSubscribe({
        authorization: 'Bearer read-token',
        tokens,
        isPublic: false,
      }),
    ).toBe(true)
    // git sends `<user>:<password>`; the user half is ignored, as in src/http.ts.
    const basic = `Basic ${btoa('walgit:rotating-token')}`
    expect(authorizeSubscribe({ authorization: basic, tokens, isPublic: false })).toBe(true)
  })

  test('refuses a missing or wrong credential', () => {
    expect(authorizeSubscribe({ authorization: null, tokens, isPublic: false })).toBe(false)
    expect(
      authorizeSubscribe({
        authorization: 'Bearer nope',
        tokens,
        isPublic: false,
      }),
    ).toBe(false)
    expect(
      authorizeSubscribe({
        authorization: 'Basic ????',
        tokens,
        isPublic: false,
      }),
    ).toBe(false)
  })

  test('a public deployment has a public stream', () => {
    // An event says a ref moved and where to — strictly less than a clone of
    // the same repository already hands over, which anyone may do here.
    expect(authorizeSubscribe({ authorization: null, tokens: [], isPublic: true })).toBe(true)
  })

  // The Private dimension (docs/adr/0013). The verdicts come from the
  // container, which is the only half that can verify a signature; what is
  // decided here is what a watch naming several repositories is worth when one
  // of them is refused.
  test('a watch is refused WHOLE when one named repository is unreadable', () => {
    const watch = [{ repo: 'open-thing' }, { repo: 'secret-thing' }]
    expect(
      authorizeSubscribe({
        authorization: null,
        tokens: [],
        isPublic: true,
        watch,
        readable: { 'open-thing': true, 'secret-thing': false },
      }),
    ).toBe(false)
  })

  test('a watch is allowed when every named repository is readable', () => {
    expect(
      authorizeSubscribe({
        authorization: null,
        tokens: [],
        isPublic: true,
        watch: [{ repo: 'open-thing' }, { repo: 'secret-thing' }],
        readable: { 'open-thing': true, 'secret-thing': true },
      }),
    ).toBe(true)
  })

  test('a repository the container did not answer for is refused', () => {
    // Fail closed: a verdict that did not arrive is not a verdict of yes.
    expect(
      authorizeSubscribe({
        authorization: null,
        tokens: [],
        isPublic: true,
        watch: [{ repo: 'secret-thing' }],
        readable: {},
      }),
    ).toBe(false)
  })

  test('no verdicts at all is a deployment that gates no reads', () => {
    // Every deployment until an operator sets `WALGIT_PRIVATE_REPOS`: the
    // watch is judged by the deployment credential alone, as it always was.
    expect(
      authorizeSubscribe({
        authorization: null,
        tokens: [],
        isPublic: true,
        watch: [{ repo: 'secret-thing' }],
      }),
    ).toBe(true)
  })

  test('the deployment credential is still checked first', () => {
    // Readable everywhere does not make a stranger a subscriber on a
    // token-gated deployment.
    expect(
      authorizeSubscribe({
        authorization: null,
        tokens,
        isPublic: false,
        watch: [{ repo: 'open-thing' }],
        readable: { 'open-thing': true },
      }),
    ).toBe(false)
  })
})

describe('authorizeAnnounce', () => {
  test('only the push path may publish', () => {
    expect(authorizeAnnounce('Bearer announce-secret', 'announce-secret')).toBe(true)
    expect(authorizeAnnounce('Bearer read-token', 'announce-secret')).toBe(false)
    expect(authorizeAnnounce(null, 'announce-secret')).toBe(false)
  })

  test('an unset secret authorizes nobody', () => {
    // The endpoint does not exist without one; this is the belt to that braces.
    expect(authorizeAnnounce('Bearer ', '')).toBe(false)
    expect(authorizeAnnounce('Bearer x', '')).toBe(false)
  })
})

describe('parseTokens', () => {
  test('reads the list the way src/server.ts reads it', () => {
    expect(parseTokens(' a , b ,, ')).toEqual(['a', 'b'])
    expect(parseTokens(undefined)).toEqual([])
  })
})

describe('parseWatch', () => {
  test('accepts the frozen wire form', () => {
    const parsed = parseWatch('{"watch":[{"repo":"my-thing","refs":["refs/heads/main"]}]}')
    expect(parsed).toEqual({
      ok: true,
      value: [{ repo: 'my-thing', refs: ['refs/heads/main'] }],
    })
  })

  test('omitted refs is a whole-repository watch', () => {
    const parsed = parseWatch('{"watch":[{"repo":"my-thing"}]}')
    expect(parsed.ok && parsed.value[0]!.refs).toBeUndefined()
  })

  test('a bad message is refused with a reason, never ignored', () => {
    // Silence would leave the client waiting forever on a subscription it
    // believes it made — indistinguishable from a repository nobody pushes to.
    for (const raw of ['not json', '[]', '{}', '{"watch":[]}', '{"watch":[{"repo":"../etc"}]}']) {
      const parsed = parseWatch(raw)
      expect(parsed.ok).toBe(false)
      expect(parsed.ok === false && parsed.error.length > 0).toBe(true)
    }
  })

  test('the repo gate matches the one a URL path goes through', () => {
    // Both go through `REPO_ID` in shared/protocol.ts, but not through the same
    // function: `normalizeRepoId` strips the address forms a URL carries first.
    // A name one accepts and the other refuses would be a hole in whichever is
    // laxer, so the two are driven from one list.
    for (const name of ['ok-name', 'a.b_c', 'A1']) {
      expect(parseWatch(`{"watch":[{"repo":"${name}"}]}`).ok).toBe(true)
      expect(normalizeRepoId(name)).toBe(name)
    }
    for (const name of ['-leading', 'has/slash', '.hidden', '']) {
      expect(parseWatch(`{"watch":[{"repo":"${name}"}]}`).ok).toBe(false)
      expect(() => normalizeRepoId(name)).toThrow()
    }
  })

  test('a ref must be a full ref name', () => {
    expect(parseWatch('{"watch":[{"repo":"r","refs":["main"]}]}').ok).toBe(false)
    expect(parseWatch('{"watch":[{"repo":"r","refs":["refs/tags/v1"]}]}').ok).toBe(true)
  })
})

describe('parseAnnounce', () => {
  test('accepts a push and a deletion', () => {
    const parsed = parseAnnounce({
      events: [
        { repo: 'my-thing', ref: 'refs/heads/main', sha: SHA_A },
        { repo: 'my-thing', ref: 'refs/heads/gone', sha: null },
      ],
    })
    expect(parsed.ok && parsed.value.events).toHaveLength(2)
  })

  test('carries which repositories changed their Reader List', () => {
    // The revocation signal (docs/adr/0013). Internal to the announce wire —
    // the container names it, the Fan-out spends it, and nothing about it
    // reaches a subscriber's socket.
    const parsed = parseAnnounce({
      events: [{ repo: 'my-thing', ref: 'refs/walgit/signers', sha: SHA_A }],
      readersChanged: ['my-thing'],
    })
    expect(parsed.ok && parsed.value.readersChanged).toEqual(['my-thing'])
  })

  test('an announcement naming none is the ordinary push', () => {
    const parsed = parseAnnounce({
      events: [{ repo: 'my-thing', ref: 'refs/heads/main', sha: SHA_A }],
    })
    expect(parsed.ok && parsed.value.readersChanged).toEqual([])
  })

  test('refuses a malformed revocation signal', () => {
    const bad = parseAnnounce({
      events: [{ repo: 'my-thing', ref: 'refs/heads/main', sha: SHA_A }],
      readersChanged: ['../etc'],
    })
    expect(bad.ok).toBe(false)
  })

  test('refuses a malformed announcement', () => {
    expect(parseAnnounce(null).ok).toBe(false)
    expect(parseAnnounce({}).ok).toBe(false)
    expect(
      parseAnnounce({
        events: [{ repo: 'r', ref: 'refs/heads/main', sha: 'zz' }],
      }).ok,
    ).toBe(false)
    expect(
      parseAnnounce({
        events: [{ repo: '/etc', ref: 'refs/heads/main', sha: SHA_A }],
      }).ok,
    ).toBe(false)
  })
})

describe('watchCovers', () => {
  const named = [{ repo: 'my-thing', refs: ['refs/heads/main'] }]
  const whole = [{ repo: 'my-thing' }]

  test('a named ref matches only itself', () => {
    expect(watchCovers(named, { repo: 'my-thing', ref: 'refs/heads/main' })).toBe(true)
    expect(watchCovers(named, { repo: 'my-thing', ref: 'refs/heads/other' })).toBe(false)
    expect(watchCovers(named, { repo: 'other', ref: 'refs/heads/main' })).toBe(false)
  })

  test('an omitted ref list covers every ref in that repository', () => {
    expect(watchCovers(whole, { repo: 'my-thing', ref: 'refs/heads/anything' })).toBe(true)
    expect(watchCovers(whole, { repo: 'other', ref: 'refs/heads/anything' })).toBe(false)
  })

  test('watchedRepos is what the handshake has to look up', () => {
    expect(watchedRepos([{ repo: 'a' }, { repo: 'a', refs: [] }, { repo: 'b' }])).toEqual([
      'a',
      'b',
    ])
  })
})

describe('handshake', () => {
  const refsByRepo = {
    'my-thing': { 'refs/heads/main': SHA_A, 'refs/heads/dev': SHA_B },
  }

  test('answers with current state, so connect and catch-up are one operation', () => {
    expect(handshake([{ repo: 'my-thing', refs: ['refs/heads/main'] }], refsByRepo)).toEqual({
      ok: true,
      refs: [{ repo: 'my-thing', ref: 'refs/heads/main', sha: SHA_A }],
    })
  })

  test('a whole-repository watch lists every ref and invents none', () => {
    const answer = handshake([{ repo: 'my-thing' }], refsByRepo)
    expect(answer.refs.map((r) => r.ref)).toEqual(['refs/heads/dev', 'refs/heads/main'])
    expect(handshake([{ repo: 'empty' }], refsByRepo).refs).toEqual([])
  })

  test('a named ref that does not exist is answered, as absent', () => {
    // The client asked about that ref, so "it is not there" is the answer —
    // and it is the same shape a deletion arrives in later.
    expect(handshake([{ repo: 'my-thing', refs: ['refs/heads/nope'] }], refsByRepo).refs).toEqual([
      { repo: 'my-thing', ref: 'refs/heads/nope', sha: null },
    ])
  })
})

describe('eventsFromChanges', () => {
  test('a moved ref carries its new sha', () => {
    expect(
      eventsFromChanges('my-thing', [{ ref: 'refs/heads/main', oldOid: SHA_A, newOid: SHA_B }]),
    ).toEqual([{ repo: 'my-thing', ref: 'refs/heads/main', sha: SHA_B }])
  })

  test('a deletion is null, not the zero oid', () => {
    // A client comparing shas must never have to know the zero oid is not a
    // commit.
    expect(
      eventsFromChanges('my-thing', [{ ref: 'refs/heads/gone', oldOid: SHA_A, newOid: ZERO_OID }]),
    ).toEqual([{ repo: 'my-thing', ref: 'refs/heads/gone', sha: null }])
  })

  test('non-ref updates are not events', () => {
    expect(eventsFromChanges('my-thing', [{ ref: 'HEAD', oldOid: SHA_A, newOid: SHA_B }])).toEqual(
      [],
    )
  })
})

describe('the wire', () => {
  test('carries no cursor of any kind', () => {
    // ADR-0009: events are latest state. A `seq` or a `since` on the wire would
    // be a promise of replay, and a second source of truth beside index.json.
    const wire = [
      encode(
        handshake([{ repo: 'r', refs: ['refs/heads/main'] }], {
          r: { 'refs/heads/main': SHA_A },
        }),
      ),
      encode({ repo: 'r', ref: 'refs/heads/main', sha: SHA_B }),
      encode({ repo: 'r', ref: 'refs/heads/main', sha: null }),
    ].join('\n')

    for (const forbidden of ['seq', 'since', 'cursor', 'offset', 'version']) {
      expect(wire).not.toContain(forbidden)
    }
  })

  test('the paths are the ones the Worker routes and the container does not', () => {
    expect(EVENTS_PATH).toBe('/_walgit/events')
    expect(ANNOUNCE_PATH).toBe('/_walgit/announce')
  })
})

describe('caps', () => {
  // A client over the cap has to know how far over it is to split its
  // subscription; a bare limit makes it guess.
  test('a subscribe over the cap names the cap and the count asked for', () => {
    const watch = Array.from({ length: MAX_WATCH_ENTRIES + 3 }, (_, i) => ({
      repo: `repo-${i}`,
    }))
    const parsed = parseWatch(JSON.stringify({ watch }))

    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.error).toContain(String(MAX_WATCH_ENTRIES))
    expect(parsed.error).toContain(String(MAX_WATCH_ENTRIES + 3))
  })

  test('exactly the cap is allowed', () => {
    const watch = Array.from({ length: MAX_WATCH_ENTRIES }, (_, i) => ({ repo: `repo-${i}` }))
    expect(parseWatch(JSON.stringify({ watch })).ok).toBe(true)
  })

  test('too many refs names the cap, the count and the repository', () => {
    const refs = Array.from({ length: MAX_REFS_PER_ENTRY + 1 }, (_, i) => `refs/heads/b${i}`)
    const parsed = parseWatch(JSON.stringify({ watch: [{ repo: 'demo', refs }] }))

    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.error).toContain(String(MAX_REFS_PER_ENTRY))
    expect(parsed.error).toContain(String(MAX_REFS_PER_ENTRY + 1))
    expect(parsed.error).toContain('demo')
  })
})

describe('no wildcard', () => {
  // A wildcard on a public deployment is a firehose of strangers' pushes, so
  // there is no spelling of one: every entry names a repository, and the
  // repo-id gate rejects the characters a wildcard would need.
  test.each(['*', '**', 'a*', '.*', '%', 'all', 'demo/*'])(
    'rejects %p as a repository name',
    (repo) => {
      const parsed = parseWatch(JSON.stringify({ watch: [{ repo }] }))
      if (repo === 'all') {
        // A repository genuinely named "all" is a repository, not a wildcard.
        expect(parsed.ok).toBe(true)
        return
      }
      expect(parsed.ok).toBe(false)
    },
  )

  test('there is no watch form that omits the repository', () => {
    expect(parseWatch(JSON.stringify({ watch: [{}] })).ok).toBe(false)
    expect(parseWatch(JSON.stringify({ watch: [{ refs: ['refs/heads/main'] }] })).ok).toBe(false)
    expect(parseWatch(JSON.stringify({ watch: 'all' })).ok).toBe(false)
  })
})

describe('reconnecting after a drop', () => {
  // What makes closing a slow subscriber safe: no history is owed, so the
  // client that comes back is immediately correct from its handshake alone.
  test('the handshake carries current state, whatever was missed', () => {
    const watch = [{ repo: 'demo', refs: ['refs/heads/main'] }]
    const answer = handshake(watch, { demo: { 'refs/heads/main': SHA_B } })

    expect(answer.refs).toEqual([{ repo: 'demo', ref: 'refs/heads/main', sha: SHA_B }])
  })
})

/**
 * `merged`: the Proposals a target's move landed (docs/adr/0018). Part of the
 * event rather than a second call, so an agent watching `main` learns it from
 * the move — and absent, never empty, when the move landed nothing.
 */
describe('merged on a ref event', () => {
  test('a target move carries the ids the push merged', () => {
    expect(
      eventsFromChanges('my-thing', [{ ref: 'refs/heads/main', oldOid: SHA_A, newOid: SHA_B }], {
        'refs/heads/main': ['fix-auth'],
      }),
    ).toEqual([{ repo: 'my-thing', ref: 'refs/heads/main', sha: SHA_B, merged: ['fix-auth'] }])
  })

  test('a move that merged nothing carries no field at all', () => {
    const [event] = eventsFromChanges(
      'my-thing',
      [{ ref: 'refs/heads/main', oldOid: SHA_A, newOid: SHA_B }],
      { 'refs/heads/other': ['fix-auth'] },
    )
    expect(event).toEqual({ repo: 'my-thing', ref: 'refs/heads/main', sha: SHA_B })
    expect('merged' in event!).toBe(false)
  })

  test('the announce door passes the ids through', () => {
    const parsed = parseAnnounce({
      events: [{ repo: 'my-thing', ref: 'refs/heads/main', sha: SHA_A, merged: ['fix-auth'] }],
    })
    expect(parsed.ok && parsed.value.events[0]).toEqual({
      repo: 'my-thing',
      ref: 'refs/heads/main',
      sha: SHA_A,
      merged: ['fix-auth'],
    })
  })

  test('refuses ids that are not Proposal ids', () => {
    const bad = (merged: unknown) =>
      parseAnnounce({
        events: [{ repo: 'my-thing', ref: 'refs/heads/main', sha: SHA_A, merged }],
      }).ok
    expect(bad('fix-auth')).toBe(false)
    expect(bad(['fix/auth'])).toBe(false)
    expect(bad([''])).toBe(false)
    expect(bad([7])).toBe(false)
  })
})

describe('admitSocket', () => {
  test('admits while neither the total nor the source is full', () => {
    expect(admitSocket([], 'tenant:a')).toEqual({ ok: true })
    expect(admitSocket(['tenant:a', 'tenant:b'], 'tenant:a')).toEqual({ ok: true })
  })

  test('refuses a source at its share, and only that source', () => {
    const held = Array.from({ length: MAX_SOCKETS_PER_SOURCE }, () => 'tenant:greedy')
    expect(admitSocket(held, 'tenant:greedy')).toEqual({ ok: false, reason: 'source' })
    expect(admitSocket(held, 'tenant:someone-else')).toEqual({ ok: true })
  })

  test('refuses everyone once the deployment is full', () => {
    const held = Array.from({ length: MAX_SOCKETS_TOTAL }, (_, n) => `tenant:c${n}`)
    expect(admitSocket(held, 'tenant:new')).toEqual({ ok: false, reason: 'full' })
  })

  test('both limits are settings, and junk leaves the defaults in force', () => {
    expect(socketLimitsFromEnv({})).toEqual({ total: 1000, perSource: 25 })
    expect(
      socketLimitsFromEnv({
        WALGIT_MAX_EVENT_SOCKETS: '5000',
        WALGIT_MAX_EVENT_SOCKETS_PER_SOURCE: '400',
      }),
    ).toEqual({ total: 5000, perSource: 400 })
    for (const bad of ['0', '-3', '2.5', 'lots', '']) {
      expect(
        socketLimitsFromEnv({
          WALGIT_MAX_EVENT_SOCKETS: bad,
          WALGIT_MAX_EVENT_SOCKETS_PER_SOURCE: bad,
        }),
      ).toEqual({ total: 1000, perSource: 25 })
    }
  })

  test('a deployment whose subscribers share one secret can raise its share', () => {
    const held = Array.from({ length: MAX_SOCKETS_PER_SOURCE }, () => 'secret:shared')
    expect(admitSocket(held, 'secret:shared').ok).toBe(false)
    expect(admitSocket(held, 'secret:shared', { total: 1000, perSource: 100 }).ok).toBe(true)
    expect(admitSocket(held, 'secret:other', { total: 25, perSource: 100 })).toEqual({
      ok: false,
      reason: 'full',
    })
  })

  test('one socket per credential is the normal case: a watch names many repositories', () => {
    expect(MAX_SOCKETS_PER_SOURCE).toBeGreaterThan(1)
    expect(MAX_WATCH_ENTRIES).toBeGreaterThan(MAX_SOCKETS_PER_SOURCE)
  })
})

describe('socketSourceOf: a socket is counted by who opened it, never by the header it sent', () => {
  const SECRET = 'deployment-secret-one'
  const OTHER = 'deployment-secret-two'
  const tokens = [SECRET, OTHER]
  const basic = (user: string, password: string) => `Basic ${btoa(`${user}:${password}`)}`

  const issuer = async () => {
    const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
    return { privateKey: pair.privateKey, keys: base64UrlEncode(raw) }
  }

  /** The source the Durable Object would name for this upgrade (`worker/events-do.ts`). */
  const sourceOf = async (authorization: string | null, address: string | null, keys?: string) =>
    socketSourceOf({
      authorization,
      address,
      tokens,
      scoped: await scopedAccessOf(authorization, { keys, known: tokens }),
    })

  /** Open sockets one after another, as the object does, and say how many got in. */
  const openAll = async (
    upgrades: { authorization: string | null; address: string | null }[],
    keys?: string,
  ) => {
    const held: string[] = []
    let refused = 0
    for (const { authorization, address } of upgrades) {
      const source = await sourceOf(authorization, address, keys)
      if (admitSocket(held, source).ok) held.push(source)
      else refused += 1
    }
    return { admitted: held.length, refused }
  }

  test('one secret under rotating usernames and casings is one source', async () => {
    const spellings = [
      `Bearer ${SECRET}`,
      `bearer ${SECRET}`,
      `BEARER ${SECRET}`,
      basic('walgit', SECRET),
      basic('someone-else', SECRET),
      basic('', SECRET),
      `basic ${btoa(`x:${SECRET}`)}`,
    ]
    const sources = await Promise.all(spellings.map((header) => sourceOf(header, '198.51.100.7')))
    expect(new Set(sources).size).toBe(1)
    expect(sources[0]).toMatch(/^secret:[0-9a-f]{16}$/)
    // The secret itself is not what is kept.
    expect(sources[0]).not.toContain(SECRET)
    // Another secret is another holder, and the address plays no part.
    expect(await sourceOf(`Bearer ${OTHER}`, '198.51.100.7')).not.toBe(sources[0])
    expect(await sourceOf(`Bearer ${SECRET}`, '203.0.113.9')).toBe(sources[0]!)
  })

  test('a holder who varies the username on every socket still stops at its share', async () => {
    const upgrades = Array.from({ length: MAX_SOCKETS_PER_SOURCE + 10 }, (_, n) => ({
      authorization: n % 2 === 0 ? basic(`user-${n}`, SECRET) : `bEaReR ${SECRET}`,
      address: `198.51.100.${n}`,
    }))
    expect(await openAll(upgrades)).toEqual({ admitted: MAX_SOCKETS_PER_SOURCE, refused: 10 })
  })

  test('one tenant minting a fresh scoped token per socket is one source', async () => {
    const { privateKey, keys } = await issuer()
    const now = Math.floor(Date.now() / 1000)
    const tokenFor = (n: number, sub: string | undefined) =>
      mintScopedToken(privateKey, {
        // A different repository, mode and issue time each: nothing about the
        // token repeats but the tenant.
        repo: `project-${n}`,
        mode: n % 2 === 0 ? 'read' : 'write',
        iat: now - n,
        exp: now + 600 + n,
        ...(sub === undefined ? {} : { sub }),
      })
    const minted = await Promise.all(
      Array.from({ length: MAX_SOCKETS_PER_SOURCE + 5 }, (_, n) => tokenFor(n, 'tenant-a')),
    )
    expect(new Set(minted).size).toBe(minted.length)
    const upgrades = minted.map((token, n) => ({
      authorization: n % 2 === 0 ? `Bearer ${token}` : basic(`u${n}`, token),
      address: `198.51.100.${n}`,
    }))
    expect(await openAll(upgrades, keys)).toEqual({
      admitted: MAX_SOCKETS_PER_SOURCE,
      refused: 5,
    })
    expect(await sourceOf(`Bearer ${minted[0]}`, null, keys)).toBe('tenant:tenant-a')
    // Another tenant is not held back by the first.
    expect(await sourceOf(`Bearer ${await tokenFor(1, 'tenant-b')}`, null, keys)).toBe(
      'tenant:tenant-b',
    )
    // A token that names no tenant counts as its repository.
    expect(await sourceOf(`Bearer ${await tokenFor(3, undefined)}`, null, keys)).toBe(
      'repository:project-3',
    )
  })

  test('on a public host an unverified header is counted by address, whatever it says', async () => {
    // Nothing here verifies: random bearers, a Basic pair, no header at all.
    const upgrades = Array.from({ length: MAX_SOCKETS_PER_SOURCE + 8 }, (_, n) => ({
      authorization:
        n % 3 === 0 ? null : n % 3 === 1 ? `Bearer random-${n}` : basic(`u${n}`, `p${n}`),
      address: '203.0.113.50',
    }))
    expect(await openAll(upgrades)).toEqual({ admitted: MAX_SOCKETS_PER_SOURCE, refused: 8 })
    expect(await sourceOf('Bearer anything', '203.0.113.50')).toBe('address:203.0.113.50')
    // Another address is another source, so one client cannot fill the total
    // by typing headers, and does not shut a neighbour out.
    expect(await sourceOf('Bearer anything', '203.0.113.51')).toBe('address:203.0.113.51')
    // With no address to read, the unverified share one count.
    expect(await sourceOf('Bearer x', null)).toBe('address:unknown')
    expect(await sourceOf(null, '  ')).toBe('address:unknown')
  })

  test('a scoped token that does not verify is not its claimed tenant', async () => {
    const { keys } = await issuer()
    const forger = await issuer()
    const now = Math.floor(Date.now() / 1000)
    const forged = await mintScopedToken(forger.privateKey, {
      repo: 'project-1',
      mode: 'read',
      iat: now,
      exp: now + 600,
      sub: 'tenant-a',
    })
    expect(await sourceOf(`Bearer ${forged}`, '203.0.113.60', keys)).toBe('address:203.0.113.60')
  })
})
