/**
 * Host merges (docs/adr/0022) over the real thing: a real handler with real
 * hooks over a file store, so a merge is shown to be an ordinary push — the
 * Index moves under the publish's compare-and-swap, and a clone afterwards
 * reads the result back like any other commit.
 */
import { afterEach, afterAll, beforeAll, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { capabilitiesFrom, type CapabilityEnv } from '../shared/capabilities'
import { renderLlms } from '../shared/llms'
import { BROWSE_PATH, MERGE_PATH } from '../shared/protocol'
import { base64UrlEncode, mintScopedToken } from '../shared/scoped-token'
import { loadIndex } from '../shared/wal-index'
import { compareRevs } from './browse'
import { ensureBareRepo } from './cache'
import { gitAsyncWithin } from './git'
import { runGitHttpBackend } from './git-backend'
import { createHttpHandler, type BrowseReads } from './http'
import {
  checkMergeable,
  createMergeOps,
  MERGED_FROM,
  parseMergeRequest,
  REQUESTED_BY,
  verdictFromPushOutput,
  withTrailers,
} from './merge'
import { FileStore } from './store'
import { syncRepo } from './sync'
import { commitIndex } from './wal-index'

const ADMIN = 'admin-s3cret'

const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
  'sign',
  'verify',
])) as CryptoKeyPair
const PUBLIC_KEY = base64UrlEncode(
  new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)),
)
const now = Math.floor(Date.now() / 1000)
const scoped = (mode: 'read' | 'write', repo: string) =>
  mintScopedToken(pair.privateKey, { repo, mode, iat: now - 10, exp: now + 600 })

const AUTHOR = { name: 'Ada Example', email: 'ada@example.com' }

let server: ReturnType<typeof Bun.serve>
let off: ReturnType<typeof Bun.serve>
let scratch: string
let storeDir: string
let reposDir: string
let store: FileStore

const run = async (cwd: string, ...args: string[]) => {
  const child = Bun.spawn(['git', '-c', 'credential.helper=', ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_ASKPASS: '/usr/bin/false',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (status !== 0) throw new Error(`git ${args.join(' ')} failed: ${out}${err}`)
  return out.trim()
}

function handlerFor(env: CapabilityEnv) {
  return createHttpHandler({
    reposDir,
    tokens: [ADMIN],
    public: false,
    scopedTokenKeys: PUBLIC_KEY,
    ensureRepo: ensureBareRepo,
    syncRepo: (repo) => syncRepo(store, repo),
    runBackend: runGitHttpBackend,
    capabilities: capabilitiesFrom(env),
    merge: createMergeOps({
      store,
      ensureRepo: ensureBareRepo,
      syncRepo: (repo) => syncRepo(store, repo),
      signerLists: true,
      // Read at merge time, so one test can turn it on (`WALGIT_MERGE_REQUESTED_BY`).
      get recordRequester() {
        return recordRequester
      },
    }),
  })
}

/** Whether squash merges name who asked; off, as a deployment's is, unless a test asks. */
let recordRequester = false

beforeAll(() => {
  reposDir = fs.mkdtempSync(path.join(os.tmpdir(), 'walgit-repos-'))
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'walgit-work-'))
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'walgit-store-'))
  store = new FileStore(storeDir)
  // The hooks are children of git, a child of this process: this is theirs.
  process.env.WALGIT_STORE_DIR = storeDir
  server = Bun.serve({ port: 0, idleTimeout: 0, fetch: handlerFor({ WALGIT_MERGE: '1' }) })
  off = Bun.serve({ port: 0, idleTimeout: 0, fetch: handlerFor({}) })
})

afterAll(() => {
  server.stop(true)
  off.stop(true)
  delete process.env.WALGIT_STORE_DIR
  for (const dir of [reposDir, scratch, storeDir]) fs.rmSync(dir, { recursive: true, force: true })
})

const remote = (name: string) => `http://walgit:${ADMIN}@127.0.0.1:${server.port}/${name}.git`

/**
 * A repository with `main` and `feature`, pushed over HTTP like any client's.
 * `feature` branches from `main`'s first commit; `diverge` adds a commit to
 * `main` after it, so a fast-forward is no longer possible.
 */
async function makeRepo(
  name: string,
  opts: { diverge?: 'clean' | 'conflict' } = {},
): Promise<{ work: string; main: string; feature: string }> {
  const work = path.join(scratch, `${name}-work`)
  fs.mkdirSync(work)
  await run(work, 'init', '-q', '-b', 'main')
  fs.writeFileSync(path.join(work, 'README.md'), '# base\n')
  fs.writeFileSync(path.join(work, 'shared.txt'), 'one\ntwo\nthree\n')
  await run(work, 'add', '.')
  await run(work, 'commit', '-qm', 'base')
  await run(work, 'checkout', '-qb', 'feature')
  fs.writeFileSync(path.join(work, 'feature.txt'), 'new work\n')
  fs.writeFileSync(path.join(work, 'shared.txt'), 'one\nTWO\nthree\n')
  await run(work, 'add', '.')
  await run(work, 'commit', '-qm', 'feature work')
  await run(work, 'checkout', '-q', 'main')
  if (opts.diverge === 'clean') {
    fs.writeFileSync(path.join(work, 'main.txt'), 'main moved on\n')
    await run(work, 'add', '.')
    await run(work, 'commit', '-qm', 'main moves on')
  } else if (opts.diverge === 'conflict') {
    fs.writeFileSync(path.join(work, 'shared.txt'), 'one\ndeux\nthree\n')
    await run(work, 'add', '.')
    await run(work, 'commit', '-qm', 'main edits the same line')
  }
  await run(work, 'push', '-q', remote(name), 'main', 'feature')
  return {
    work,
    main: await run(work, 'rev-parse', 'main'),
    feature: await run(work, 'rev-parse', 'feature'),
  }
}

const merge = (
  name: string,
  body: unknown,
  credential: string | null = ADMIN,
  port = server.port,
) =>
  fetch(`http://127.0.0.1:${port}${MERGE_PATH}?repo=${name}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(credential ? { authorization: `Bearer ${credential}` } : {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

type Merged = {
  repo: string
  method: string
  commit: string
  source: { ref: string; oid: string }
  target: { ref: string; previous: string; oid: string }
  files: { path: string; status: string }[]
  totals: { files: number }
}

describe('fast-forward', () => {
  test('moves the target to the source, through the log', async () => {
    const { main, feature } = await makeRepo('ff')
    const res = await merge('ff', {
      source: 'feature',
      target: 'main',
      method: 'fast-forward',
      expected: main,
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as Merged
    expect(body.commit).toBe(feature)
    expect(body.target).toEqual({ ref: 'refs/heads/main', previous: main, oid: feature })
    expect(body.source).toEqual({ ref: 'refs/heads/feature', oid: feature })
    expect(body.files.map((file) => [file.path, file.status])).toEqual([
      ['feature.txt', 'added'],
      ['shared.txt', 'modified'],
    ])
    expect((await loadIndex(store, 'ff')).index.refs['refs/heads/main']).toBe(feature)
  }, 30_000)

  test('refuses a target that is not an ancestor of the source, and writes nothing', async () => {
    const { main } = await makeRepo('non-ff', { diverge: 'clean' })
    const before = await loadIndex(store, 'non-ff')
    const res = await merge('non-ff', {
      source: 'feature',
      target: 'main',
      method: 'fast-forward',
      expected: main,
    })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toBe('not-fast-forward')
    expect((await loadIndex(store, 'non-ff')).etag).toBe(before.etag)
  }, 30_000)
})

describe('squash', () => {
  test('one commit whose parent is the target and whose tree is the three-way merge', async () => {
    const { main } = await makeRepo('squash', { diverge: 'clean' })
    const res = await merge('squash', {
      source: 'feature',
      target: 'main',
      method: 'squash',
      expected: main,
      message: 'Land the feature',
      author: AUTHOR,
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as Merged
    expect(body.target.previous).toBe(main)
    expect(body.target.oid).toBe(body.commit)
    expect(body.files.map((file) => file.path).toSorted()).toEqual(['feature.txt', 'shared.txt'])
    expect((await loadIndex(store, 'squash')).index.refs['refs/heads/main']).toBe(body.commit)

    const clone = path.join(scratch, 'squash-clone')
    await run(scratch, 'clone', '-q', remote('squash'), clone)
    expect(await run(clone, 'rev-parse', 'HEAD')).toBe(body.commit)
    // Exactly one parent, and it is the target as it was.
    expect(await run(clone, 'rev-list', '--parents', '-n', '1', 'HEAD')).toBe(
      `${body.commit} ${main}`,
    )
    expect(await run(clone, 'log', '-1', '--format=%s|%an|%ae|%cn')).toBe(
      'Land the feature|Ada Example|ada@example.com|Ada Example',
    )
    expect((await run(clone, 'ls-tree', '-r', '--name-only', 'HEAD')).split('\n')).toEqual([
      'README.md',
      'feature.txt',
      'main.txt',
      'shared.txt',
    ])
    expect(fs.readFileSync(path.join(clone, 'shared.txt'), 'utf8')).toBe('one\nTWO\nthree\n')
    expect(fs.readFileSync(path.join(clone, 'main.txt'), 'utf8')).toBe('main moved on\n')
  }, 30_000)

  test('a conflict is a 409 naming the paths, and nothing is written', async () => {
    const { main } = await makeRepo('conflict', { diverge: 'conflict' })
    const before = await loadIndex(store, 'conflict')
    const res = await merge('conflict', {
      source: 'feature',
      target: 'main',
      method: 'squash',
      expected: main,
      message: 'Land the feature',
      author: AUTHOR,
    })
    expect(res.status).toBe(409)
    const body = (await res.json()) as { error: string; conflicts: string[] }
    expect(body.error).toBe('conflict')
    expect(body.conflicts).toEqual(['shared.txt'])
    expect((await loadIndex(store, 'conflict')).etag).toBe(before.etag)
  }, 30_000)
})

describe('the compare-and-swap', () => {
  test('a stale expected id is a 409 and nothing is written', async () => {
    const { feature, main } = await makeRepo('stale')
    const before = await loadIndex(store, 'stale')
    for (const method of ['fast-forward', 'squash'] as const) {
      const res = await merge('stale', {
        source: 'feature',
        target: 'main',
        method,
        expected: feature,
        message: 'm',
        author: AUTHOR,
      })
      expect(res.status).toBe(409)
      const body = (await res.json()) as { error: string; actual: string; expected: string }
      expect(body).toMatchObject({ error: 'stale', actual: main, expected: feature })
    }
    const after = await loadIndex(store, 'stale')
    expect(after.etag).toBe(before.etag)
    expect(after.index.refs['refs/heads/main']).toBe(main)
  }, 30_000)

  test('a target moved after the Index was checked is refused by the lease', async () => {
    // The up-front check passes; then another push lands, and reaches the
    // Cache, before this merge's own push does. What refuses it must be the
    // lease, not the check that already said yes.
    //
    // The interloper moves `main` to a commit that is STILL an ancestor of the
    // source, so the fast-forward would succeed if nothing held the lease — a
    // plain non-fast-forward refusal cannot be what catches it.
    const { main, work } = await makeRepo('in-flight')
    await run(work, 'checkout', '-q', 'feature')
    fs.writeFileSync(path.join(work, 'more.txt'), 'a second feature commit\n')
    await run(work, 'add', '.')
    await run(work, 'commit', '-qm', 'more feature work')
    await run(work, 'push', '-q', remote('in-flight'), 'feature')
    const interloper = await run(work, 'rev-parse', 'feature~1')

    let moved = false
    const ops = createMergeOps({
      store,
      ensureRepo: ensureBareRepo,
      syncRepo: async (repo) => {
        if (!moved) {
          moved = true
          await run(work, 'push', '-q', remote('in-flight'), 'feature~1:refs/heads/main')
        }
        return syncRepo(store, repo)
      },
      signerLists: false,
    })
    const result = await ops.merge(
      { repoId: 'in-flight', dir: path.join(reposDir, 'in-flight.git') },
      { source: 'feature', target: 'main', method: 'fast-forward', expected: main },
      { requestedBy: 'test', mayMoveProtected: false },
    )
    expect(moved).toBe(true)
    expect(result).toMatchObject({ kind: 'stale', expected: main, actual: interloper })
    expect((await loadIndex(store, 'in-flight')).index.refs['refs/heads/main']).toBe(interloper)
  }, 30_000)

  test('an Index moved behind the Cache is refused by the publish compare-and-swap', async () => {
    // The Cache still holds `expected`, so the lease passes and receive-pack
    // takes the push; only the Index has moved (another node's write, not yet
    // seen here). What refuses it is `reference-transaction`'s publish.
    const { main, feature } = await makeRepo('publish-cas')
    const elsewhere = 'b'.repeat(40)
    const ops = createMergeOps({
      store,
      ensureRepo: ensureBareRepo,
      syncRepo: async (repo) => {
        await syncRepo(store, repo)
        const loaded = await loadIndex(store, 'publish-cas')
        const moved = await commitIndex(
          store,
          { ...loaded.index, refs: { ...loaded.index.refs, 'refs/heads/main': elsewhere } },
          loaded.etag,
        )
        expect(moved.ok).toBe(true)
      },
      signerLists: false,
    })
    const result = await ops.merge(
      { repoId: 'publish-cas', dir: path.join(reposDir, 'publish-cas.git') },
      { source: 'feature', target: 'main', method: 'fast-forward', expected: main },
      { requestedBy: 'test', mayMoveProtected: false },
    )
    expect(result).toMatchObject({ kind: 'stale', expected: main, actual: elsewhere })
    expect((await loadIndex(store, 'publish-cas')).index.refs['refs/heads/main']).toBe(elsewhere)
    // And the Cache did not move either: the aborted transaction left it.
    const cached = await run(path.join(reposDir, 'publish-cas.git'), 'rev-parse', 'refs/heads/main')
    expect(cached).toBe(main)
    expect(cached).not.toBe(feature)
  }, 30_000)

  test('of two merges racing for one target, exactly one wins', async () => {
    const { main, work } = await makeRepo('race', { diverge: 'clean' })
    // A second branch, so the two squashes are two different commits.
    await run(work, 'checkout', '-qb', 'other', main)
    fs.writeFileSync(path.join(work, 'other.txt'), 'other work\n')
    await run(work, 'add', '.')
    await run(work, 'commit', '-qm', 'other work')
    await run(work, 'push', '-q', remote('race'), 'other')

    const squash = (source: string) =>
      merge('race', {
        source,
        target: 'main',
        method: 'squash',
        expected: main,
        message: `Land ${source}`,
        author: AUTHOR,
      })
    const results = await Promise.all([squash('feature'), squash('other')])
    const statuses = results.map((res) => res.status).toSorted()
    expect(statuses).toEqual([200, 409])

    const winner = (await results.find((res) => res.status === 200)!.json()) as Merged
    const loser = (await results.find((res) => res.status === 409)!.json()) as { error: string }
    expect(['stale', 'contended']).toContain(loser.error)
    const { index } = await loadIndex(store, 'race')
    expect(index.refs['refs/heads/main']).toBe(winner.commit)
  }, 60_000)
})

describe('a Signer List', () => {
  test('refuses a host merge with a message saying why, and nothing moves', async () => {
    const { main } = await makeRepo('claimed')
    const loaded = await loadIndex(store, 'claimed')
    const claimed = await commitIndex(
      store,
      {
        ...loaded.index,
        claim: { signers: ['SHA256:someListedKey'], ts: new Date().toISOString() },
      },
      loaded.etag,
    )
    expect(claimed.ok).toBe(true)

    const res = await merge('claimed', {
      source: 'feature',
      target: 'main',
      method: 'fast-forward',
      expected: main,
    })
    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: string; message: string }
    expect(body.error).toBe('signed')
    expect(body.message).toContain('Signer List')
    expect((await loadIndex(store, 'claimed')).index.refs['refs/heads/main']).toBe(main)
  }, 30_000)
})

describe('who may merge', () => {
  let main: string
  const body = () => ({ source: 'feature', target: 'main', method: 'fast-forward', expected: main })

  beforeAll(async () => {
    main = (await makeRepo('authz')).main
  }, 30_000)

  test('no credential is a 401', async () => {
    expect((await merge('authz', body(), null)).status).toBe(401)
  })

  test('a read token for the repository is a 403', async () => {
    const res = await merge('authz', body(), await scoped('read', 'authz'))
    expect(res.status).toBe(403)
    expect(await res.text()).toContain('not push to it')
  })

  test("another repository's write token is a 403", async () => {
    const res = await merge('authz', body(), await scoped('write', 'elsewhere'))
    expect(res.status).toBe(403)
    expect(await res.text()).toContain('"elsewhere"')
  })

  test('nothing moved on any of those', async () => {
    expect((await loadIndex(store, 'authz')).index.refs['refs/heads/main']).toBe(main)
  })

  test("the repository's write token merges", async () => {
    const res = await merge('authz', body(), await scoped('write', 'authz'))
    expect(res.status).toBe(200)
  }, 30_000)
})

describe('with WALGIT_MERGE off', () => {
  test('the route does not exist', async () => {
    const { main } = await makeRepo('flag-off')
    const res = await merge(
      'flag-off',
      { source: 'feature', target: 'main', method: 'fast-forward', expected: main },
      ADMIN,
      off.port,
    )
    expect(res.status).toBe(404)
    expect((await loadIndex(store, 'flag-off')).index.refs['refs/heads/main']).toBe(main)
  }, 30_000)
})

describe('the request', () => {
  test('a malformed body is a 400 naming what is wrong', async () => {
    const oid = 'a'.repeat(40)
    for (const [bad, says] of [
      ['not json', 'not JSON'],
      [{ target: 'main', method: 'squash', expected: oid }, '"source"'],
      [{ source: 'f', target: 'main', method: 'rebase', expected: oid }, '"method"'],
      [{ source: 'f', target: 'main', method: 'fast-forward', expected: 'abc123' }, '"expected"'],
      [{ source: 'f', target: 'main', method: 'squash', expected: oid, author: AUTHOR }, 'message'],
      [{ source: 'f', target: 'main', method: 'squash', expected: oid, message: 'm' }, '"author"'],
      [
        {
          source: 'f',
          target: 'main',
          method: 'squash',
          expected: oid,
          message: 'a\u0000b',
          author: AUTHOR,
        },
        'control characters',
      ],
    ] as const) {
      const parsed = parseMergeRequest(typeof bad === 'string' ? bad : JSON.stringify(bad))
      expect(parsed.ok).toBe(false)
      if (!parsed.ok) expect(parsed.message).toContain(says)
    }
    const res = await merge('authz', 'not json')
    expect(res.status).toBe(400)
    // JSON, like every other refusal of this route.
    expect(((await res.json()) as { error: string }).error).toBe('invalid')
  })

  test('a name nobody has pushed to is a 404 that creates nothing', async () => {
    const res = await merge('never-pushed', {
      source: 'feature',
      target: 'main',
      method: 'fast-forward',
      expected: 'a'.repeat(40),
    })
    expect(res.status).toBe(404)
    expect(fs.existsSync(path.join(reposDir, 'never-pushed.git'))).toBe(false)
  })
})

describe('what a merge refuses', () => {
  test('a source the target already holds is a 409 up-to-date', async () => {
    const { feature } = await makeRepo('up-to-date')
    const res = await merge('up-to-date', {
      source: 'main',
      target: 'feature',
      method: 'fast-forward',
      expected: feature,
    })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toBe('up-to-date')
  }, 30_000)

  test('two histories with nothing in common are a 400 unrelated', async () => {
    const { main, work } = await makeRepo('unrelated')
    await run(work, 'checkout', '-q', '--orphan', 'island')
    await run(work, 'rm', '-qrf', '.')
    fs.writeFileSync(path.join(work, 'island.txt'), 'no shared history\n')
    await run(work, 'add', '.')
    await run(work, 'commit', '-qm', 'island')
    await run(work, 'push', '-q', remote('unrelated'), 'island')
    const res = await merge('unrelated', {
      source: 'island',
      target: 'main',
      method: 'squash',
      expected: main,
      message: 'm',
      author: AUTHOR,
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe('unrelated')
  }, 30_000)

  test('a target that is not a branch is a 400, and a non-branch source merges', async () => {
    const { main, work, feature } = await makeRepo('odd-refs')
    await run(work, 'tag', 'v1', 'main')
    await run(work, 'push', '-q', remote('odd-refs'), 'v1', 'feature:refs/walgit/proposals/main/x')
    for (const target of ['v1', 'refs/walgit/proposals/main/x']) {
      const res = await merge('odd-refs', {
        source: 'feature',
        target,
        method: 'fast-forward',
        expected: main,
      })
      expect(res.status).toBe(400)
      expect(((await res.json()) as { message: string }).message).toContain('not a branch')
    }
    const res = await merge('odd-refs', {
      source: 'refs/walgit/proposals/main/x',
      target: 'main',
      method: 'fast-forward',
      expected: main,
    })
    expect(res.status).toBe(200)
    expect((await loadIndex(store, 'odd-refs')).index.refs['refs/heads/main']).toBe(feature)
  }, 30_000)
})

// The hooks are children of git, a child of this process, and read their
// policy from its environment — which is how a deployment sets it too.
const withEnv = async (vars: Record<string, string>, body: () => Promise<void>) => {
  const saved = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]))
  Object.assign(process.env, vars)
  try {
    await body()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

describe('the rules a push meets', () => {
  test('a size cap refuses a squash as it refuses a push: 422, in its own words', async () => {
    const { main } = await makeRepo('capped', { diverge: 'clean' })
    await withEnv({ WALGIT_MAX_PUSH_BYTES: '1' }, async () => {
      const res = await merge('capped', {
        source: 'feature',
        target: 'main',
        method: 'squash',
        expected: main,
        message: 'Land it',
        author: AUTHOR,
      })
      const body = (await res.json()) as { error: string; message: string }
      expect(res.status).toBe(422)
      expect(body.error).toBe('refused')
      expect(body.message).toMatch(/larger than|exceeds maximum allowed size/)
    })
    expect((await loadIndex(store, 'capped')).index.refs['refs/heads/main']).toBe(main)
  }, 30_000)

  test('append-only admits a merge, which only ever moves a branch forward', async () => {
    const { main, feature } = await makeRepo('append-only')
    await withEnv({ WALGIT_APPEND_ONLY: '1' }, async () => {
      const res = await merge('append-only', {
        source: 'feature',
        target: 'main',
        method: 'fast-forward',
        expected: main,
      })
      expect(res.status).toBe(200)
    })
    expect((await loadIndex(store, 'append-only')).index.refs['refs/heads/main']).toBe(feature)
  }, 30_000)

  test('a merge is counted against the per-source window, as a push is', async () => {
    const { main } = await makeRepo('windowed', { diverge: 'clean' })
    const limited = Bun.serve({
      port: 0,
      idleTimeout: 0,
      fetch: handlerFor({ WALGIT_MERGE: '1', WALGIT_MAX_PUSHES_PER_SOURCE: '1' }),
    })
    try {
      const squash = (message: string) =>
        fetch(`http://127.0.0.1:${limited.port}${MERGE_PATH}?repo=windowed`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${ADMIN}`,
            'cf-connecting-ip': '203.0.113.7',
          },
          body: JSON.stringify({
            source: 'feature',
            target: 'main',
            method: 'squash',
            expected: main,
            message,
            author: AUTHOR,
          }),
        })
      expect((await squash('first')).status).toBe(200)
      const second = await squash('second')
      expect(second.status).toBe(429)
      expect(((await second.json()) as { error: string }).error).toBe('rate-limited')
    } finally {
      limited.stop(true)
    }
  }, 30_000)
})

describe('the manual', () => {
  test('/llms.txt describes a merge only where the route exists', () => {
    const on = renderLlms('git.example.com', capabilitiesFrom({ WALGIT_MERGE: '1' }))
    const without = renderLlms('git.example.com', capabilitiesFrom({}))
    expect(on).toContain(`${MERGE_PATH}?repo=`)
    expect(on).toContain('"expected"')
    expect(without).not.toContain(MERGE_PATH)
  })
})

test('every merge leaves no scratch repository behind', () => {
  const left = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('walgit-merge-'))
  expect(left).toEqual([])
})

describe('a replay of a merge that already landed', () => {
  const squash = (name: string, expected: string, over: Record<string, unknown> = {}) =>
    merge(name, {
      source: 'feature',
      target: 'main',
      method: 'squash',
      expected,
      message: 'Land the feature',
      author: AUTHOR,
      ...over,
    })

  test('a squash whose reply was lost is answered as the merge it was, and moves nothing', async () => {
    const { main } = await makeRepo('replay-squash', { diverge: 'clean' })
    const first = await squash('replay-squash', main)
    expect(first.status).toBe(200)
    const landed = (await first.json()) as Merged & { already?: boolean }
    expect(landed.already).toBeUndefined()
    const before = await loadIndex(store, 'replay-squash')

    // The caller never saw that answer; it asks again with the `expected` it had.
    const again = await squash('replay-squash', main)
    expect(again.status).toBe(200)
    const replay = (await again.json()) as Merged & { already?: boolean }
    expect(replay.already).toBe(true)
    expect(replay.commit).toBe(landed.commit)
    expect(replay.target).toEqual({ ref: 'refs/heads/main', previous: main, oid: landed.commit })
    expect(replay.files.map((file) => file.path).toSorted()).toEqual(['feature.txt', 'shared.txt'])
    expect((await loadIndex(store, 'replay-squash')).etag).toBe(before.etag)
  }, 30_000)

  test('a fast-forward replay is recognised too', async () => {
    const { main, feature } = await makeRepo('replay-ff')
    const body = { source: 'feature', target: 'main', method: 'fast-forward', expected: main }
    expect((await merge('replay-ff', body)).status).toBe(200)
    const again = await merge('replay-ff', body)
    expect(again.status).toBe(200)
    const replay = (await again.json()) as Merged & { already?: boolean }
    expect(replay.already).toBe(true)
    expect(replay.commit).toBe(feature)
  }, 30_000)

  test('it is still stale once somebody else has moved the target on', async () => {
    const { main } = await makeRepo('replay-moved', { diverge: 'clean' })
    expect((await squash('replay-moved', main)).status).toBe(200)

    // Another writer lands a commit on main after the merge.
    const other = path.join(scratch, 'replay-moved-other')
    await run(scratch, 'clone', '-q', remote('replay-moved'), other)
    fs.writeFileSync(path.join(other, 'later.txt'), 'later\n')
    await run(other, 'add', '.')
    await run(other, 'commit', '-qm', 'later')
    await run(other, 'push', '-q', 'origin', 'main')

    const again = await squash('replay-moved', main)
    expect(again.status).toBe(409)
    expect(((await again.json()) as { error: string }).error).toBe('stale')
  }, 30_000)

  test('a different merge onto the same expected id is not mistaken for the replay', async () => {
    const { main } = await makeRepo('replay-other', { diverge: 'clean' })
    expect((await squash('replay-other', main)).status).toBe(200)
    // Another branch aimed at the same `expected`: stale, not "already".
    const work = path.join(scratch, 'replay-other-b')
    await run(scratch, 'clone', '-q', remote('replay-other'), work)
    await run(work, 'checkout', '-qb', 'other', main)
    fs.writeFileSync(path.join(work, 'other.txt'), 'other\n')
    await run(work, 'add', '.')
    await run(work, 'commit', '-qm', 'other work')
    await run(work, 'push', '-q', 'origin', 'other')
    const res = await squash('replay-other', main, { source: 'other' })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toBe('stale')
  }, 30_000)
})

describe('a squash records what was merged, and who asked only where the deployment says so', () => {
  afterEach(() => {
    recordRequester = false
  })

  test('by default the commit names the source commit and nobody', async () => {
    const { main, feature } = await makeRepo('trailers-default', { diverge: 'clean' })
    const token = await mintScopedToken(pair.privateKey, {
      repo: 'trailers-default',
      mode: 'write',
      iat: now - 10,
      exp: now + 600,
      sub: 'ada@example.com',
    })
    const res = await merge(
      'trailers-default',
      {
        source: 'feature',
        target: 'main',
        method: 'squash',
        expected: main,
        message: 'Land it',
        author: AUTHOR,
      },
      token,
    )
    expect(res.status).toBe(200)
    const { commit } = (await res.json()) as Merged
    const clone = path.join(scratch, 'trailers-default-clone')
    await run(scratch, 'clone', '-q', remote('trailers-default'), clone)
    const message = await run(clone, 'log', '-1', '--format=%B', commit)
    expect(message).toContain(`${MERGED_FROM}: ${feature}`)
    // The token's `sub` is not written into history unless asked for.
    expect(message).not.toContain(REQUESTED_BY)
    expect(message).not.toContain('ada@example.com')
  }, 30_000)

  test('Merged-from is the source commit and Requested-by is the verified credential', async () => {
    recordRequester = true
    const { main, feature } = await makeRepo('trailers', { diverge: 'clean' })
    const res = await merge('trailers', {
      source: 'feature',
      target: 'main',
      method: 'squash',
      expected: main,
      message: 'Land the feature\n\nWith a body.',
      author: AUTHOR,
    })
    expect(res.status).toBe(200)
    const { commit } = (await res.json()) as Merged
    const clone = path.join(scratch, 'trailers-clone')
    await run(scratch, 'clone', '-q', remote('trailers'), clone)
    const message = await run(clone, 'log', '-1', '--format=%B', commit)
    expect(message.startsWith('Land the feature\n\nWith a body.')).toBe(true)
    expect(message).toContain(`${MERGED_FROM}: ${feature}`)
    expect(message).toContain(`${REQUESTED_BY}: admin credential`)
    // git reads them as trailers.
    const trailers = await run(
      clone,
      'log',
      '-1',
      '--format=%(trailers:key=Merged-from,valueonly)',
      commit,
    )
    expect(trailers).toBe(feature)
  }, 30_000)

  test('a scoped token with a sub names the tenant, not the request body', async () => {
    recordRequester = true
    const { main } = await makeRepo('trailers-sub', { diverge: 'clean' })
    const token = await mintScopedToken(pair.privateKey, {
      repo: 'trailers-sub',
      mode: 'write',
      iat: now - 10,
      exp: now + 600,
      sub: 'tenant-42',
    })
    const res = await merge(
      'trailers-sub',
      {
        source: 'feature',
        target: 'main',
        method: 'squash',
        expected: main,
        message: 'Land it',
        author: { name: 'Someone Else', email: 'else@example.com' },
      },
      token,
    )
    expect(res.status).toBe(200)
    const { commit } = (await res.json()) as Merged
    const clone = path.join(scratch, 'trailers-sub-clone')
    await run(scratch, 'clone', '-q', remote('trailers-sub'), clone)
    const message = await run(clone, 'log', '-1', '--format=%B', commit)
    expect(message).toContain(`${REQUESTED_BY}: tenant-42`)
  }, 30_000)
})

describe("the host trailers and the caller's", () => {
  const host = ['Merged-from: abc', 'Requested-by: someone']

  test("a message with no trailers gets the host's as a paragraph of their own", () => {
    expect(withTrailers('Land it', host)).toBe(
      'Land it\n\nMerged-from: abc\nRequested-by: someone\n',
    )
    expect(withTrailers('Land it\n\nWith a body.\n\n', host)).toBe(
      'Land it\n\nWith a body.\n\nMerged-from: abc\nRequested-by: someone\n',
    )
  })

  test("a message ending in trailers keeps them as trailers: the host's join the block", () => {
    expect(withTrailers('Land it\n\nCo-authored-by: Ada <ada@example.com>\n', host)).toBe(
      'Land it\n\nCo-authored-by: Ada <ada@example.com>\nMerged-from: abc\nRequested-by: someone\n',
    )
  })

  test('a subject shaped like a trailer is still a subject', () => {
    expect(withTrailers('fix: a thing', host)).toBe(
      'fix: a thing\n\nMerged-from: abc\nRequested-by: someone\n',
    )
  })
})

describe('what a failed merge push meant', () => {
  test('a rule saying no is a refusal, in its own words', () => {
    const said = verdictFromPushOutput(
      'refs/heads/main',
      'remote: walgit: this repository takes signed pushes only\n',
      false,
    )
    expect(said).toEqual({
      kind: 'refused',
      message: 'walgit: this repository takes signed pushes only',
    })
  })

  test('a hook that FAILED is an outage to retry, never a 422', () => {
    const verdict = verdictFromPushOutput(
      'refs/heads/main',
      'remote: walgit: internal error: connect ETIMEDOUT 203.0.113.9:443\n',
      false,
    )
    expect(verdict.kind).toBe('unavailable')
    // …and nothing of the fault's detail reaches the caller.
    expect(JSON.stringify(verdict)).not.toContain('203.0.113.9')
  })

  test('a lost race is contended', () => {
    for (const output of [
      'remote: walgit: refs/heads/main moved under this push (index has abc, push expected def)',
      'error: failed to lock',
      ' ! [rejected] main -> main (stale info)',
    ]) {
      expect(verdictFromPushOutput('refs/heads/main', output, false).kind).toBe('contended')
    }
  })

  test('a push that never finished is unavailable, and says it may still land', () => {
    const verdict = verdictFromPushOutput(
      'refs/heads/main',
      'walgit: the push did not finish',
      true,
    )
    expect(verdict.kind).toBe('unavailable')
    expect((verdict as { message: string }).message).toContain('may still land')
  })

  test('the per-push size cap git enforces is a refusal', () => {
    const verdict = verdictFromPushOutput(
      'refs/heads/main',
      'fatal: pack exceeds maximum allowed size',
      false,
    )
    expect(verdict.kind).toBe('refused')
  })
})

describe("an author git would refuse is the caller's mistake, found up front", () => {
  const squash = (name: string) =>
    parseMergeRequest(
      JSON.stringify({
        source: 'a',
        target: 'main',
        method: 'squash',
        expected: 'a'.repeat(40),
        message: 'm',
        author: { name, email: 'ada@example.com' },
      }),
    )

  test('a name that is only punctuation or whitespace is refused', () => {
    for (const name of ['.', ',', '...', ' . ', '; ;', '"', "'"]) {
      expect(squash(name).ok).toBe(false)
    }
  })

  test('an ordinary name with punctuation in it is fine', () => {
    for (const name of ['Ada Example', 'A. Lovelace', "O'Brien", 'ada.l']) {
      expect(squash(name).ok).toBe(true)
    }
  })
})

describe('the Cache is only a cache', () => {
  /** A handler with the web view on and the real readers, over the same store. `reposDir` is assigned in `beforeAll`, so it is built per request. */
  const askWeb = (query: string) => {
    const handler = createHttpHandler({
      reposDir,
      tokens: [ADMIN],
      public: false,
      ensureRepo: ensureBareRepo,
      syncRepo: (repo) => syncRepo(store, repo),
      runBackend: runGitHttpBackend,
      capabilities: capabilitiesFrom({ WALGIT_WEB: '1' }),
      browse: {
        readIndex: async (repoId) => {
          const { index, etag } = await loadIndex(store, repoId)
          return etag === null ? null : { refs: index.refs, lastPush: null }
        },
        listTree: async () => [],
        statBlob: async () => null,
        readBlob: async () => null,
        listCommits: async () => [],
        compare: (repo, base, head, limits) => compareRevs(repo.dir, base, head, limits),
      },
    })
    return handler(
      new Request(`http://walgit.test/_walgit/browse?${query}`, {
        headers: { authorization: `Bearer ${ADMIN}` },
      }),
    )
  }

  test('a compare and a merge on a wiped Cache rebuild it from the log, and the merge survives another wipe', async () => {
    const { main, feature } = await makeRepo('cold', { diverge: 'clean' })
    const dir = path.join(reposDir, 'cold.git')

    // The container slept and its disk was wiped.
    fs.rmSync(dir, { recursive: true, force: true })
    expect(fs.existsSync(dir)).toBe(false)
    const compared = await askWeb(`repo=cold&op=compare&base=main&head=${feature}`)
    expect(compared.status).toBe(200)
    const answer = (await compared.json()) as { files: { path: string }[] }
    expect(answer.files.map((f) => f.path).toSorted()).toEqual(['feature.txt', 'shared.txt'])

    fs.rmSync(dir, { recursive: true, force: true })
    const merged = await merge('cold', {
      source: 'feature',
      target: 'main',
      method: 'squash',
      expected: main,
      message: 'Land it',
      author: AUTHOR,
    })
    expect(merged.status).toBe(200)
    const { commit } = (await merged.json()) as Merged

    // Wiped again: the squash commit must come back from the log, not from the
    // disk it was built on, which is what "durable before acknowledged" means.
    fs.rmSync(dir, { recursive: true, force: true })
    const clone = path.join(scratch, 'cold-clone')
    await run(scratch, 'clone', '-q', remote('cold'), clone)
    expect(await run(clone, 'rev-parse', 'HEAD')).toBe(commit)
    expect(await run(clone, 'log', '-1', '--format=%B')).toContain(`${MERGED_FROM}: ${feature}`)
    expect(await run(clone, 'fsck', '--no-dangling')).toBe('')
  }, 60_000)
})

describe('op=mergeable: would this branch merge, without writing anything', () => {
  /** The real readers over the same store, as `src/server.ts` wires them. */
  const reads = (over: Partial<BrowseReads> = {}): BrowseReads => ({
    readIndex: async (repoId) => {
      const { index, etag } = await loadIndex(store, repoId)
      return etag === null ? null : { refs: index.refs, lastPush: null }
    },
    listTree: async () => [],
    statBlob: async () => null,
    readBlob: async () => null,
    listCommits: async () => [],
    mergeable: (repo, base, head, limits) => checkMergeable(repo.dir, base, head, limits.timeoutMs),
    ...over,
  })
  const handlerWith = (env: CapabilityEnv, over: Partial<BrowseReads> = {}) =>
    createHttpHandler({
      reposDir,
      tokens: [ADMIN],
      public: false,
      scopedTokenKeys: PUBLIC_KEY,
      ensureRepo: ensureBareRepo,
      syncRepo: (repo) => syncRepo(store, repo),
      runBackend: runGitHttpBackend,
      capabilities: capabilitiesFrom({ WALGIT_WEB: '1', ...env }),
      browse: reads(over),
    })
  const check = (
    handler: (req: Request) => Promise<Response>,
    query: string,
    headers: Record<string, string> = { authorization: `Bearer ${ADMIN}` },
  ) => handler(new Request(`http://walgit.test${BROWSE_PATH}?op=mergeable&${query}`, { headers }))
  const ask = (query: string, credential = ADMIN) =>
    check(handlerWith({}), query, { authorization: `Bearer ${credential}` })

  type Answer = {
    repo: string
    result: 'clean' | 'conflict'
    paths: string[]
    truncated: boolean
    upToDate: boolean
    base: string
    head: string
    mergeBase: string
  }

  /**
   * Everything a check could have written into the served repository: its
   * Index (etag and refs), the Cache's refs, every file under the Cache's
   * `objects/`, and git's index (which a bare Cache has none of, and must
   * still have none of after).
   */
  async function footprint(name: string) {
    const { index, etag } = await loadIndex(store, name)
    const dir = path.join(reposDir, `${name}.git`)
    const objects = (fs.readdirSync(path.join(dir, 'objects'), { recursive: true }) as string[])
      .map(String)
      .toSorted()
    return {
      etag,
      refs: index.refs,
      cacheRefs: await run(dir, 'for-each-ref', '--format=%(refname) %(objectname)'),
      objects,
      gitIndex: fs.existsSync(path.join(dir, 'index')),
    }
  }

  test('clean: answers the result, the peeled commits and the merge base, and writes nothing', async () => {
    const { work, main, feature } = await makeRepo('mergeable-clean', { diverge: 'clean' })
    // The push above went through this Cache, so it is warm: the footprint is
    // taken BEFORE the first check, which is the one that would write.
    const before = await footprint('mergeable-clean')

    const res = await ask(`repo=mergeable-clean&base=${main}&head=${feature}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = (await res.json()) as Answer
    expect(body.repo).toBe('mergeable-clean')
    expect(body.result).toBe('clean')
    expect(body.paths).toEqual([])
    expect(body.truncated).toBe(false)
    expect(body.upToDate).toBe(false)
    expect(body.base).toBe(main)
    expect(body.head).toBe(feature)
    expect(body.mergeBase).toBe(await run(work, 'merge-base', main, feature))

    // The other way round, the head is already in the base: clean, and up to date.
    const back = (await (
      await ask(`repo=mergeable-clean&base=${feature}&head=${main}`)
    ).json()) as Answer
    expect(back.result).toBe('clean')
    expect(back.upToDate).toBe(false)
    const mb = await run(work, 'merge-base', main, feature)
    const held = (await (
      await ask(`repo=mergeable-clean&base=${main}&head=${mb}`)
    ).json()) as Answer
    expect(held.result).toBe('clean')
    expect(held.upToDate).toBe(true)

    expect(await footprint('mergeable-clean')).toEqual(before)
    expect(before.gitIndex).toBe(false)
  }, 30_000)

  test('conflict: names the conflicted paths, and no ref moved and no object was added', async () => {
    const { main, feature } = await makeRepo('mergeable-conflict', { diverge: 'conflict' })
    const before = await footprint('mergeable-conflict')

    const res = await ask(`repo=mergeable-conflict&base=${main}&head=${feature}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Answer
    expect(body.result).toBe('conflict')
    expect(body.paths).toEqual(['shared.txt'])
    expect(body.truncated).toBe(false)
    expect(body.base).toBe(main)
    expect(body.head).toBe(feature)

    // merge-tree wrote a merged tree and a blob with conflict markers: into
    // the throwaway repository, never into the Cache.
    expect(await footprint('mergeable-conflict')).toEqual(before)
  }, 30_000)

  test('the merge itself still conflicts afterwards: the check took nothing from it', async () => {
    const { main } = await makeRepo('mergeable-then-merge', { diverge: 'conflict' })
    const feature = (await loadIndex(store, 'mergeable-then-merge')).index.refs[
      'refs/heads/feature'
    ]!
    expect(
      (
        (await (
          await ask(`repo=mergeable-then-merge&base=${main}&head=${feature}`)
        ).json()) as Answer
      ).result,
    ).toBe('conflict')
    const res = await merge('mergeable-then-merge', {
      source: 'feature',
      target: 'main',
      method: 'squash',
      expected: main,
      message: 'Land it',
      author: AUTHOR,
    })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { conflicts: string[] }).conflicts).toEqual(['shared.txt'])
  }, 30_000)

  test('a commit the Cache does not hold is a 404', async () => {
    const { main } = await makeRepo('mergeable-unknown')
    const res = await ask(`repo=mergeable-unknown&base=${main}&head=${'0'.repeat(40)}`)
    expect(res.status).toBe(404)
  }, 30_000)

  test('a ref name, an abbreviation or a missing side is a 400: both sides are full commit ids', async () => {
    const { main, feature } = await makeRepo('mergeable-names')
    for (const query of [
      `base=main&head=${feature}`,
      `base=${main}&head=feature`,
      `base=${main.slice(0, 12)}&head=${feature}`,
      `base=${main}`,
      '',
    ]) {
      const res = await ask(`repo=mergeable-names&${query}`)
      expect(res.status).toBe(400)
    }
  }, 30_000)

  test('two histories with nothing in common are a 400', async () => {
    const { work, main } = await makeRepo('mergeable-unrelated')
    await run(work, 'checkout', '-q', '--orphan', 'island')
    await run(work, 'rm', '-rqf', '.')
    fs.writeFileSync(path.join(work, 'island.txt'), 'alone\n')
    await run(work, 'add', '.')
    await run(work, 'commit', '-qm', 'island')
    await run(work, 'push', '-q', remote('mergeable-unrelated'), 'island')
    const island = await run(work, 'rev-parse', 'island')
    const res = await ask(`repo=mergeable-unrelated&base=${main}&head=${island}`)
    expect(res.status).toBe(400)
  }, 30_000)

  test('a name nobody has pushed to is a 404 that creates nothing', async () => {
    const oid = 'a'.repeat(40)
    const res = await ask(`repo=mergeable-nobody&base=${oid}&head=${oid}`)
    expect(res.status).toBe(404)
    expect(fs.existsSync(path.join(reposDir, 'mergeable-nobody.git'))).toBe(false)
  })

  test("a read token for the repository may ask; another repository's token is a 403", async () => {
    const { main, feature } = await makeRepo('mergeable-tokens')
    const q = `repo=mergeable-tokens&base=${main}&head=${feature}`
    expect((await ask(q, await scoped('read', 'mergeable-tokens'))).status).toBe(200)
    expect((await ask(q, await scoped('write', 'mergeable-tokens'))).status).toBe(200)
    expect((await ask(q, await scoped('read', 'someone-else'))).status).toBe(403)
    expect((await check(handlerWith({}), q, {})).status).toBe(401)
  }, 30_000)

  test('it does not exist with WALGIT_WEB off', async () => {
    const off = createHttpHandler({
      reposDir,
      tokens: [ADMIN],
      public: false,
      ensureRepo: ensureBareRepo,
      runBackend: runGitHttpBackend,
      capabilities: capabilitiesFrom({}),
      browse: reads(),
    })
    const oid = 'a'.repeat(40)
    expect((await check(off, `repo=anything&base=${oid}&head=${oid}`)).status).toBe(404)
  })

  test('it is never charged against the per-source push window', async () => {
    const { main, feature } = await makeRepo('mergeable-window')
    // One handler, so one limiter: the window the checks would have spent is
    // the window the merge below is admitted from.
    const limited = createHttpHandler({
      reposDir,
      tokens: [ADMIN],
      public: false,
      ensureRepo: ensureBareRepo,
      syncRepo: (repo) => syncRepo(store, repo),
      runBackend: runGitHttpBackend,
      capabilities: capabilitiesFrom({
        WALGIT_WEB: '1',
        WALGIT_MERGE: '1',
        WALGIT_MAX_PUSHES_PER_SOURCE: '1',
      }),
      browse: reads(),
      merge: createMergeOps({
        store,
        ensureRepo: ensureBareRepo,
        syncRepo: (repo) => syncRepo(store, repo),
        signerLists: true,
      }),
    })
    const headers = { authorization: `Bearer ${ADMIN}`, 'cf-connecting-ip': '203.0.113.9' }
    for (let i = 0; i < 3; i++) {
      const res = await check(
        limited,
        `repo=mergeable-window&base=${main}&head=${feature}`,
        headers,
      )
      expect(res.status).toBe(200)
    }
    // The window of ONE push is still unspent: the merge is admitted.
    const merged = await limited(
      new Request(`http://walgit.test${MERGE_PATH}?repo=mergeable-window`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          source: 'feature',
          target: 'main',
          method: 'fast-forward',
          expected: main,
        }),
      }),
    )
    expect(merged.status).toBe(200)
  }, 30_000)

  test('it shares the compare gate: past the in-flight cap it is a retryable 429', async () => {
    const { main, feature } = await makeRepo('mergeable-gate')
    let finish: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      finish = resolve
    })
    let started = 0
    /** Until `n` requests are inside the gate: polled, not slept on, so a loaded box cannot race it. */
    const inside = async (n: number) => {
      for (let i = 0; i < 400 && started < n; i++) await Bun.sleep(5)
      expect(started).toBe(n)
    }
    const gated = handlerWith(
      {},
      {
        mergeable: async (repo, base, head, limits) => {
          started += 1
          await held
          return checkMergeable(repo.dir, base, head, limits.timeoutMs)
        },
        // A compare held the same way, to show the two take slots from ONE gate.
        compare: async () => {
          started += 1
          await held
          return null
        },
      },
    )
    const q = `repo=mergeable-gate&base=${main}&head=${feature}`
    const from = (address: string) => ({
      authorization: `Bearer ${ADMIN}`,
      'cf-connecting-ip': address,
    })

    // One source: two slots, the third refused.
    const first = check(gated, q, from('203.0.113.1'))
    const second = check(gated, q, from('203.0.113.1'))
    await inside(2)
    const third = await check(gated, q, from('203.0.113.1'))
    expect(third.status).toBe(429)
    expect(third.headers.get('retry-after')).toBe('2')

    // The instance: four more sources fill the total of six (one of them a
    // compare), and a seventh source is refused.
    const fourth = check(gated, q, from('203.0.113.2'))
    const more = [check(gated, q, from('203.0.113.5')), check(gated, q, from('203.0.113.6'))]
    const compare = gated(
      new Request(
        `http://walgit.test${BROWSE_PATH}?repo=mergeable-gate&op=compare&base=${main}&head=${feature}`,
        {
          headers: from('203.0.113.3'),
        },
      ),
    )
    await inside(6)
    expect((await check(gated, q, from('203.0.113.4'))).status).toBe(429)
    expect(started).toBe(6)

    finish()
    expect((await first).status).toBe(200)
    expect((await second).status).toBe(200)
    expect((await fourth).status).toBe(200)
    for (const res of await Promise.all(more)) expect(res.status).toBe(200)
    await compare
    // Released: the slots come back.
    expect((await check(gated, q, from('203.0.113.1'))).status).toBe(200)
  }, 30_000)

  test('a client that disconnects stops the check: the handler hands its signal on', async () => {
    const { main, feature } = await makeRepo('mergeable-gone')
    const controller = new AbortController()
    let sawAbort = false
    const gated = handlerWith(
      {},
      {
        mergeable: async (_repo, _base, _head, limits) => {
          // What `checkMergeable` does with it is the next test; here, that
          // the request's own signal is the one that arrives.
          await new Promise<void>((resolve) => {
            limits.signal!.addEventListener('abort', () => resolve(), { once: true })
            controller.abort()
          })
          sawAbort = limits.signal!.aborted
          return 'too-large'
        },
      },
    )
    const res = await gated(
      new Request(
        `http://walgit.test${BROWSE_PATH}?op=mergeable&repo=mergeable-gone&base=${main}&head=${feature}`,
        { headers: { authorization: `Bearer ${ADMIN}` }, signal: controller.signal },
      ),
    )
    expect(sawAbort).toBe(true)
    expect(res.status).toBe(503)
  }, 30_000)

  test('git run under a deadline is killed when its signal aborts, long before the deadline', async () => {
    const controller = new AbortController()
    const started = Date.now()
    setTimeout(() => controller.abort(), 100)
    const res = await gitAsyncWithin(
      ['-c', 'alias.slow=!sleep 5', 'slow'],
      10_000,
      {},
      controller.signal,
    )
    expect(res.timedOut).toBe(true)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  test('a check past its budget is a 503, and leaves nothing behind', async () => {
    const { main, feature } = await makeRepo('mergeable-budget', { diverge: 'conflict' })
    const dir = path.join(reposDir, 'mergeable-budget.git')
    expect(await checkMergeable(dir, main, feature, 0)).toBe('too-large')
    // A caller that has gone is answered the same way, without git being run.
    expect(await checkMergeable(dir, main, feature, 10_000, AbortSignal.abort())).toBe('too-large')
    const res = await check(
      handlerWith({}, { mergeable: async () => 'too-large' }),
      `repo=mergeable-budget&base=${main}&head=${feature}`,
    )
    expect(res.status).toBe(503)
  }, 30_000)

  test('checkMergeable caps the paths it answers and says so', async () => {
    const work = path.join(scratch, 'many-conflicts')
    fs.mkdirSync(work)
    await run(work, 'init', '-q', '-b', 'main')
    const files = 305
    for (let i = 0; i < files; i++) fs.writeFileSync(path.join(work, `f${i}.txt`), 'base\n')
    await run(work, 'add', '.')
    await run(work, 'commit', '-qm', 'base')
    await run(work, 'checkout', '-qb', 'feature')
    for (let i = 0; i < files; i++) fs.writeFileSync(path.join(work, `f${i}.txt`), 'feature\n')
    await run(work, 'commit', '-qam', 'feature')
    await run(work, 'checkout', '-q', 'main')
    for (let i = 0; i < files; i++) fs.writeFileSync(path.join(work, `f${i}.txt`), 'main\n')
    await run(work, 'commit', '-qam', 'main')
    // Commit ids, as the route takes them: the throwaway repository borrows the
    // objects and none of the refs.
    const answer = await checkMergeable(
      path.join(work, '.git'),
      await run(work, 'rev-parse', 'main'),
      await run(work, 'rev-parse', 'feature'),
      10_000,
    )
    if (answer === null || typeof answer === 'string') throw new Error(`unexpected ${answer}`)
    expect(answer.result).toBe('conflict')
    expect(answer.paths).toHaveLength(300)
    expect(answer.truncated).toBe(true)
  }, 30_000)

  test('/llms.txt describes it where the web view exists', () => {
    expect(renderLlms('git.example.com', capabilitiesFrom({ WALGIT_WEB: '1' }))).toContain(
      'op=mergeable',
    )
    expect(renderLlms('git.example.com', capabilitiesFrom({}))).not.toContain('op=mergeable')
  })

  test('every check, on every path, removes its throwaway repository', async () => {
    const { main, feature } = await makeRepo('mergeable-leak', { diverge: 'conflict' })
    const dir = path.join(reposDir, 'mergeable-leak.git')
    const ours = () =>
      new Set(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('walgit-mergeable-')))
    // Directories some other run holds are not ours: only what THESE calls left counts.
    const before = ours()
    expect(((await checkMergeable(dir, main, feature, 10_000)) as { result: string }).result).toBe(
      'conflict',
    )
    expect(await checkMergeable(dir, main, 'f'.repeat(40), 10_000)).toBeNull()
    expect(await checkMergeable(dir, main, feature, 0)).toBe('too-large')
    const left = [...ours()].filter((name) => !before.has(name))
    expect(left).toEqual([])
  }, 30_000)
})
