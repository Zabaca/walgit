/**
 * A server that asks for a credential lets in the keys it names (docs/adr/0032).
 *
 * At `createHttpHandler`, with the verifier handed in, as
 * `private-read.test.ts` does and for the same reason: who is let in is a
 * question of the order the gates are asked in.
 */
import { describe, expect, test } from 'bun:test'

import { capabilitiesFrom } from '../shared/capabilities'
import {
  BROWSE_PATH,
  MCP_PATH,
  MERGE_PATH,
  PROVENANCE_PATH,
  REPOS_PATH,
  EVENTS_PATH,
} from '../shared/protocol'
import { mintScopedToken } from '../shared/scoped-token'
import type { Claim } from '../shared/wal-index'
import { admittedKeysProblems } from './admitted-keys'
import { createHttpHandler } from './http'
import { readChallengeNonce } from './private'

const SEED = 'read-seed'
const NOW = 1_757_000_000_000
const TOKEN = 's3cret'
const fingerprint = (letter: string) => `SHA256:${letter.repeat(43)}`
const SIGNER = fingerprint('b')
const READER = fingerprint('a')
/** Proves a key perfectly well, and is not in the setting. */
const STRANGER = fingerprint('c')

const TS = '2026-09-12T00:00:00.000Z'
const CLAIMS: Record<string, Claim> = {
  listed: { signers: [SIGNER], readers: [READER], ts: TS },
  open: { signers: [SIGNER], ts: TS },
  others: { signers: [STRANGER], readers: [], ts: TS },
}

const ENV: Record<string, string> = {
  WALGIT_SIGNER_LISTS: '1',
  WALGIT_PUSH_CERT_SEED: 'nonce-seed',
  WALGIT_PRIVATE_REPOS: SEED,
  WALGIT_ADMITTED_KEYS: `${SIGNER}, ${READER}\n`,
  WALGIT_WEB: '1',
  WALGIT_PROPOSALS: '1',
  WALGIT_MERGE: '1',
  WALGIT_ADMIN: '1',
}

/** A key, as a `walgit-read` signature this test can make without a keypair. */
const credential = (key: string, named = key) =>
  `Basic ${btoa(`${named}:${key.replace('SHA256:', '')} over ${readChallengeNonce(SEED, NOW)}`)}`

/** The server, wired from an environment the way `src/server.ts` wires it. */
function server(
  env: Record<string, string> = ENV,
  { store = true, keys = undefined as string | undefined, claims = CLAIMS } = {},
) {
  const verified: string[] = []
  const served: string[] = []
  const handler = createHttpHandler({
    reposDir: '/srv/repos',
    tokens: [TOKEN],
    public: env.WALGIT_PUBLIC === '1',
    ensureRepo: (repo) => repo,
    runBackend: async ({ repo }) => {
      served.push(repo.repoId)
      return new Response('backend ran')
    },
    capabilities: capabilitiesFrom(env),
    admittedKeys: env.WALGIT_ADMITTED_KEYS,
    scopedTokenKeys: keys,
    readProvenance: async () => ({ provenance: {} }),
    readProposals: async () => [],
    browse: {
      readIndex: async () => ({ refs: { 'refs/heads/main': 'a'.repeat(40) }, lastPush: null }),
      listTree: async () => [],
      statBlob: async () => null,
      readBlob: async () => null,
      listCommits: async () => [],
    },
    merge: {
      merge: async () => {
        throw new Error('a key reached the merge')
      },
    },
    privateReads:
      store && env.WALGIT_PRIVATE_REPOS && env.WALGIT_SIGNER_LISTS
        ? {
            seed: env.WALGIT_PRIVATE_REPOS,
            readClaim: async (repoId) => {
              if (repoId === 'unreadable') throw new Error('index unreachable')
              return claims[repoId]
            },
            verifyRead: (message, sig) => {
              verified.push(sig)
              const [key, nonce] = sig.split(' over ')
              return key && nonce === message ? `SHA256:${key}` : null
            },
            now: () => NOW,
          }
        : undefined,
  })
  const ask = (path: string, authorization: string | null = null, method = 'GET') =>
    handler(
      new Request(`https://walgit.test${path}`, {
        method,
        headers: authorization ? { authorization } : undefined,
      }),
    )
  return { ask, verified, served }
}

const reads = (repo: string) =>
  [
    ['clone', `/${repo}.git/info/refs?service=git-upload-pack`, 'GET'],
    ['fetch', `/${repo}.git/git-upload-pack`, 'POST'],
    ['provenance', `${PROVENANCE_PATH}?repo=${repo}`, 'GET'],
    ['browse', `${BROWSE_PATH}?repo=${repo}&op=refs`, 'GET'],
    ['proposals', `/${repo}.git/proposals`, 'GET'],
  ] as const

describe('an admitted key', () => {
  test('reads a repository that names it, as a signer or as a reader', async () => {
    const { ask } = server()
    for (const [repo, key] of [
      ['listed', SIGNER],
      ['listed', READER],
      ['open', SIGNER],
    ] as const) {
      for (const [label, path, method] of reads(repo)) {
        const res = await ask(path, credential(key), method)
        expect([repo, label, res.status]).toEqual([repo, label, 200])
      }
    }
  })

  test('is refused alike where no list names it, and on a name nobody has', async () => {
    const { ask, served } = server()
    const bodies = new Set<string>()
    for (const repo of ['unclaimed-or-free', 'others', 'open', 'unreadable']) {
      for (const [, path, method] of reads(repo)) {
        const res = await ask(path, credential(READER), method)
        expect(res.status).toBe(403)
        bodies.add(await res.text())
      }
    }
    expect(bodies.size).toBe(1)
    expect(served).toEqual([])
  })

  test('is judged on the repository that would be served, however it is spelled', async () => {
    const { ask, served } = server()
    // `/listed.git.git.git` serves `listed.git`, which names nobody.
    const res = await ask(
      '/listed.git.git.git/info/refs?service=git-upload-pack',
      credential(READER),
    )
    expect(res.status).toBe(403)
    expect(served).toEqual([])
  })

  test('reaches nothing else', async () => {
    const { ask } = server()
    for (const [path, method] of [
      [REPOS_PATH, 'GET'],
      [MCP_PATH, 'POST'],
      [EVENTS_PATH, 'GET'],
      ['/anything', 'GET'],
    ] as const) {
      expect((await ask(path, credential(SIGNER), method)).status).toBe(403)
    }
    // The admin routes ask for the admin token before anything else.
    expect((await ask('/_walgit/admin/repos/listed', credential(SIGNER), 'DELETE')).status).not.toBe(
      200,
    )
    const merge = await ask(`${MERGE_PATH}?repo=listed`, credential(SIGNER), 'POST')
    expect(merge.status).toBe(403)
  })

  test('cannot push, and is told it is not offered yet', async () => {
    const { ask, served } = server()
    for (const [path, method] of [
      ['/listed.git/info/refs?service=git-receive-pack', 'GET'],
      ['/listed.git/info/refs?service=git-upload-pack&service=git-receive-pack', 'GET'],
      ['/listed.git/git-receive-pack', 'POST'],
    ] as const) {
      const res = await ask(path, credential(SIGNER), method)
      expect(res.status).toBe(403)
      expect(await res.text()).toContain('pushing with a key is not offered yet')
    }
    expect(served).toEqual([])
  })
})

describe('everyone else', () => {
  const PATH = '/listed.git/info/refs?service=git-upload-pack'

  test('a key that is not in the setting gets 401 and the verifier is never called', async () => {
    const { ask, verified } = server()
    const res = await ask(PATH, credential(STRANGER))
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toBe('Basic realm="walgit"')
    expect(await res.text()).toBe('unauthorized\n')
    expect(verified).toEqual([])
  })

  test('only the key the verifier names counts, not the one in the header', async () => {
    const { ask } = server()
    expect((await ask(PATH, credential(STRANGER, READER))).status).toBe(401)
  })

  test('no credential gets the same 401', async () => {
    const { ask } = server()
    expect((await ask(PATH)).status).toBe(401)
  })
})

describe('a token on a server with the setting', () => {
  test('the admin token reads a repository with a Reader List', async () => {
    const { ask } = server()
    for (const [, path, method] of reads('listed')) {
      expect((await ask(path, `Bearer ${TOKEN}`, method)).status).toBe(200)
    }
  })

  test('a one-repository read token reads its own, Reader List and all', async () => {
    const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair
    const keys = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString(
      'base64url',
    )
    const iat = Math.floor(Date.now() / 1000)
    const token = await mintScopedToken(pair.privateKey, {
      repo: 'listed',
      mode: 'read',
      iat,
      exp: iat + 60,
    })
    const { ask } = server(ENV, { keys })
    for (const [, path, method] of reads('listed')) {
      expect((await ask(path, `Bearer ${token}`, method)).status).toBe(200)
    }
    expect((await ask(reads('open')[0][1], `Bearer ${token}`)).status).toBe(403)
  })
})

describe('with a needed setting missing', () => {
  for (const [name, missing] of [
    ['WALGIT_SIGNER_LISTS', 'WALGIT_SIGNER_LISTS'],
    ['WALGIT_PUSH_CERT_SEED', 'WALGIT_PUSH_CERT_SEED'],
    ['WALGIT_PRIVATE_REPOS', 'WALGIT_PRIVATE_REPOS'],
    [null, 'the object store'],
  ] as const) {
    test(`${missing}: nobody is let in by a key, it is said, and tokens go on`, async () => {
      const env = { ...ENV }
      if (name) delete env[name]
      const { ask, verified } = server(env, { store: name !== null })
      for (const [, path, method] of reads('listed')) {
        expect((await ask(path, credential(SIGNER), method)).status).toBe(401)
      }
      expect(verified).toEqual([])
      expect((await ask(reads('listed')[0][1], `Bearer ${TOKEN}`)).status).toBe(200)
      expect(admittedKeysProblems(env, name !== null).join('\n')).toContain(missing)
    })
  }

  test('an entry that is no fingerprint lets nobody in, and is said', async () => {
    const env = { ...ENV, WALGIT_ADMITTED_KEYS: `not-a-key ${READER}` }
    const { ask } = server(env)
    expect((await ask(reads('listed')[0][1], credential(READER))).status).toBe(200)
    expect((await ask(reads('listed')[0][1], credential(SIGNER))).status).toBe(401)
    expect((await ask(reads('listed')[0][1], credential(READER, 'not-a-key'))).status).toBe(401)
    const said = admittedKeysProblems(env, true)
    expect(said).toHaveLength(1)
    expect(said[0]).toContain('not-a-key')
  })
})

describe('without the setting', () => {
  const env = { ...ENV }
  delete env.WALGIT_ADMITTED_KEYS

  test('a key gets 401, and a Reader List still closes a repository to a token', async () => {
    const { ask, verified } = server(env)
    const [, path] = reads('listed')[0]
    expect((await ask(path, credential(READER))).status).toBe(401)
    expect(verified).toEqual([])
    expect((await ask(path, `Bearer ${TOKEN}`)).status).toBe(401)
    expect(admittedKeysProblems(env, true)).toEqual([])
  })

  test('a public server is not changed by it', async () => {
    const open = { ...ENV, WALGIT_PUBLIC: '1' }
    const { ask } = server(open)
    const [, path] = reads('listed')[0]
    expect((await ask(path)).status).toBe(401)
    expect((await ask(path, `Bearer ${TOKEN}`)).status).toBe(401)
    expect((await ask(path, credential(READER))).status).toBe(200)
    expect((await ask('/listed.git/git-receive-pack', null, 'POST')).status).toBe(200)
    expect(admittedKeysProblems(open, true)).toEqual([])
  })
})
