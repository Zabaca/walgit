/**
 * A server that asks for a credential lets in the keys it names (docs/adr/0032).
 *
 * At `createHttpHandler`, with the verifier handed in, as
 * `private-read.test.ts` does and for the same reason: who is let in is a
 * question of the order the gates are asked in.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { capabilitiesFrom } from '../shared/capabilities'
import {
  BROWSE_PATH,
  MCP_PATH,
  MERGE_PATH,
  PROVENANCE_PATH,
  REPOS_PATH,
  EVENTS_PATH,
  PUSHER_ENV,
  SIGNERS_REF,
} from '../shared/protocol'
import { mintScopedToken } from '../shared/scoped-token'
import { loadIndex, type Claim } from '../shared/wal-index'
import { admittedKeysProblems } from './admitted-keys'
import { ensureBareRepo } from './cache'
import { runGitHttpBackend } from './git-backend'
import { createHttpHandler } from './http'
import { readChallengeNonce } from './private'
import { FileStore } from './store'
import { syncRepo } from './sync'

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
  const told: (string | undefined)[] = []
  const handler = createHttpHandler({
    reposDir: '/srv/repos',
    tokens: [TOKEN],
    public: env.WALGIT_PUBLIC === '1',
    ensureRepo: (repo) => repo,
    runBackend: async ({ repo, env: passed }) => {
      served.push(repo.repoId)
      told.push(passed?.[PUSHER_ENV])
      return new Response('backend ran')
    },
    capabilities: capabilitiesFrom(env),
    admittedKeys: env.WALGIT_ADMITTED_KEYS,
    scopedTokenKeys: keys,
    readProvenance: async () => ({ provenance: {} }),
    // What the Index holds: every listed name and `plain` have a branch, and
    // no other name is anybody's.
    readRefs: async (repoId): Promise<Record<string, string>> =>
      repoId in claims || repoId === 'plain' ? { 'refs/heads/main': 'a'.repeat(40) } : {},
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
  return { ask, verified, served, told }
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

  const pushes = (repo: string) =>
    [
      [`/${repo}.git/info/refs?service=git-receive-pack`, 'GET'],
      [`/${repo}.git/info/refs?service=git-upload-pack&service=git-receive-pack`, 'GET'],
      [`/${repo}.git/git-receive-pack`, 'POST'],
    ] as const

  test('pushes where a list names it, and to a name nobody has', async () => {
    const { ask, told } = server()
    for (const [repo, key] of [
      ['listed', SIGNER],
      // A reader too: what it may push is the hooks' question.
      ['listed', READER],
      ['nobody-has-it', READER],
    ] as const) {
      for (const [path, method] of pushes(repo)) {
        expect((await ask(path, credential(key), method)).status).toBe(200)
      }
    }
    expect(new Set(told)).toEqual(new Set([SIGNER, READER]))
  })

  test('is refused a push before it is shown the refs, in the words reading gets', async () => {
    const { ask, served } = server()
    const read = await (await ask(reads('others')[0][1], credential(READER))).text()
    for (const repo of ['plain', 'others', 'open', 'unreadable']) {
      for (const [path, method] of pushes(repo)) {
        const res = await ask(path, credential(READER), method)
        expect([repo, res.status]).toEqual([repo, 403])
        expect(await res.text()).toBe(read)
      }
    }
    expect(served).toEqual([])
  })
})

describe('what the hooks are told', () => {
  const PUSH = '/listed.git/git-receive-pack'

  test('which token came in, where the server admits keys', async () => {
    const { ask, told } = server()
    await ask(PUSH, `Bearer ${TOKEN}`, 'POST')
    expect(told).toEqual(['admin'])
  })

  test('nothing without the setting', async () => {
    const env = { ...ENV }
    delete env.WALGIT_ADMITTED_KEYS
    const { ask, told } = server(env)
    await ask(PUSH, `Bearer ${TOKEN}`, 'POST')
    expect(told).toEqual([undefined])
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

/**
 * Real `git push` through real hooks, as `protected-branches.test.ts` does it.
 * A token's push needs no signature, so none is made here; a signed one is
 * `e2e/scenarios.ts`'s.
 */
describe('real pushes on a repository handed to a key', () => {
  let scratch: string
  let store: FileStore
  let keyed: ReturnType<typeof Bun.serve>
  let plain: ReturnType<typeof Bun.serve>
  let writeToken: (repo: string) => Promise<string>
  const before: Record<string, string | undefined> = {}

  beforeAll(async () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'walgit-keys-'))
    store = new FileStore(path.join(scratch, 'store'))
    // The hooks are spawned by git: this is how they are configured.
    const hooks = {
      WALGIT_STORE_DIR: path.join(scratch, 'store'),
      WALGIT_SIGNER_LISTS: '1',
      WALGIT_PUSH_CERT_SEED: 'nonce-seed',
      WALGIT_PRIVATE_REPOS: SEED,
    }
    for (const [name, value] of Object.entries(hooks)) {
      before[name] = process.env[name]
      process.env[name] = value
    }
    const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair
    const keys = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString(
      'base64url',
    )
    const iat = Math.floor(Date.now() / 1000)
    writeToken = (repo) =>
      mintScopedToken(pair.privateKey, { repo, mode: 'write', iat, exp: iat + 600 })

    const serve = (admittedKeys: string | undefined) => {
      const env = { ...ENV, ...(admittedKeys ? {} : { WALGIT_ADMITTED_KEYS: '' }) }
      return Bun.serve({
        port: 0,
        idleTimeout: 0,
        fetch: createHttpHandler({
          reposDir: path.join(scratch, admittedKeys ? 'keyed' : 'plain'),
          tokens: [TOKEN],
          public: false,
          scopedTokenKeys: keys,
          ensureRepo: ensureBareRepo,
          syncRepo: (repo) => syncRepo(store, repo),
          runBackend: runGitHttpBackend,
          capabilities: capabilitiesFrom(env),
          admittedKeys,
          readRefs: async (repoId) => (await loadIndex(store, repoId)).index.refs,
          privateReads: {
            seed: SEED,
            readClaim: async (repoId) => (await loadIndex(store, repoId)).index.claim,
            verifyRead: (message, sig) => {
              const [key, nonce] = sig.split(' over ')
              return key && nonce === message ? `SHA256:${key}` : null
            },
            now: () => NOW,
          },
        }),
      })
    }
    keyed = serve(SIGNER)
    plain = serve(undefined)
  })

  afterAll(() => {
    keyed.stop(true)
    plain.stop(true)
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    fs.rmSync(scratch, { recursive: true, force: true })
  })

  const git = async (cwd: string, ...args: string[]) => {
    const child = Bun.spawn(['git', '-c', 'credential.helper=', ...args], {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_ASKPASS: '/usr/bin/false',
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.test',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.test',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [out, err, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { status, out: `${out}${err}` }
  }

  /** `git push` with this `Authorization` header. */
  const push = (
    server: ReturnType<typeof Bun.serve>,
    dir: string,
    repo: string,
    authorization: string,
    ...refspecs: string[]
  ) =>
    git(
      dir,
      '-c',
      `http.extraHeader=Authorization: ${authorization}`,
      'push',
      `http://127.0.0.1:${server.port}/${repo}.git`,
      ...refspecs,
    )

  /** A clone-to-be with one commit on `main`. */
  async function work(name: string): Promise<string> {
    const dir = path.join(scratch, name)
    fs.mkdirSync(dir)
    await git(dir, 'init', '-q', '-b', 'main')
    fs.writeFileSync(path.join(dir, 'README'), `${name}\n`)
    await git(dir, 'add', 'README')
    await git(dir, 'commit', '-q', '-m', name)
    return dir
  }

  /** A commit holding a Signer List of these keys, after `parent` if there is one. */
  async function listCommit(dir: string, keys: string[], parent?: string): Promise<string> {
    fs.writeFileSync(path.join(dir, 'signers'), keys.map((key) => `${key}\n`).join(''))
    const blob = (await git(dir, 'hash-object', '-w', 'signers')).out.trim()
    const made = Bun.spawnSync(['git', 'mktree'], {
      cwd: dir,
      stdin: Buffer.from(`100644 blob ${blob}\tsigners\n`),
    })
    const tree = made.stdout.toString().trim()
    const after = parent ? ['-p', parent] : []
    return (await git(dir, 'commit-tree', tree, ...after, '-m', 'list')).out.trim()
  }

  const index = async (repo: string) => (await loadIndex(store, repo)).index
  const admin = `Bearer ${TOKEN}`

  test('the admin token lists and relists; a write token pushes branches; a key signs', async () => {
    const dir = await work('handed')
    expect((await push(keyed, dir, 'handed', admin, 'main')).status).toBe(0)

    const first = await listCommit(dir, [READER])
    const given = await push(keyed, dir, 'handed', admin, `${first}:${SIGNERS_REF}`)
    expect(given.status).toBe(0)
    const second = await listCommit(dir, [SIGNER], first)
    expect((await push(keyed, dir, 'handed', admin, `${second}:${SIGNERS_REF}`)).status).toBe(0)
    expect((await index('handed')).claim?.signers).toEqual([SIGNER])

    const token = `Bearer ${await writeToken('handed')}`
    expect((await push(keyed, dir, 'handed', token, 'main:topic')).status).toBe(0)
    const third = await listCommit(dir, [READER], second)
    const taken = await push(keyed, dir, 'handed', token, `${third}:${SIGNERS_REF}`)
    expect(taken.status).not.toBe(0)
    expect(taken.out).toContain("this push changes handed's Signer List")

    const unsigned = await push(keyed, dir, 'handed', credential(SIGNER), 'main:from-a-key')
    expect(unsigned.status).not.toBe(0)
    expect(unsigned.out).toContain('this push is not signed')
    expect(unsigned.out).not.toContain('anyone can')
    expect((await index('handed')).refs['refs/heads/from-a-key']).toBeUndefined()
    expect((await index('handed')).claim?.signers).toEqual([SIGNER])
  }, 60_000)

  test('a key’s unsigned first push is told how to claim, and makes nothing', async () => {
    const dir = await work('unclaimed')
    const pushed = await push(keyed, dir, 'unclaimed', credential(SIGNER), 'main')
    expect(pushed.status).not.toBe(0)
    expect(pushed.out).toContain('A key makes unclaimed by one signed push')
    expect((await index('unclaimed')).refs).toEqual({})
  }, 60_000)

  test('without the setting every answer is as before', async () => {
    const dir = await work('before')
    expect((await push(plain, dir, 'before', admin, 'main')).status).toBe(0)
    const first = await listCommit(dir, [SIGNER])
    expect((await push(plain, dir, 'before', admin, `${first}:${SIGNERS_REF}`)).status).toBe(0)

    const second = await listCommit(dir, [READER], first)
    const token = `Bearer ${await writeToken('before')}`
    for (const [who, refspec] of [
      [admin, `${second}:${SIGNERS_REF}`],
      [token, 'main:topic'],
    ] as const) {
      const pushed = await push(plain, dir, 'before', who, refspec)
      expect(pushed.status).not.toBe(0)
      expect(pushed.out).toContain('before is held by a Signer List')
    }
    const byKey = await push(plain, dir, 'before', credential(SIGNER), 'main:topic')
    expect(byKey.status).not.toBe(0)
    expect((await index('before')).claim?.signers).toEqual([SIGNER])
  }, 60_000)
})
