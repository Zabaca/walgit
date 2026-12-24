/**
 * Protected branches (docs/adr/0031) over the real thing: a real handler with
 * real hooks over a file store and a real `git push`, so what is asserted is
 * what a client is told and what the log holds afterwards.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { capabilitiesFrom } from '../shared/capabilities'
import { MERGE_PATH } from '../shared/protocol'
import { base64UrlEncode, mintScopedToken } from '../shared/scoped-token'
import { loadIndex } from '../shared/wal-index'
import { createAdminOps } from './admin'
import { ensureBareRepo } from './cache'
import { runGitHttpBackend } from './git-backend'
import { createHttpHandler } from './http'
import { createMergeOps } from './merge'
import { protectedBranchesFrom } from './protected-branches'
import { FileStore } from './store'
import { syncRepo } from './sync'

const ADMIN = 'admin-s3cret'

const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
  'sign',
  'verify',
])) as CryptoKeyPair
const PUBLIC_KEY = base64UrlEncode(
  new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)),
)
const now = Math.floor(Date.now() / 1000)

/** A scoped token: an ordinary write key, or one that may move protected branches. */
const key = (repo: string, extra: { move_protected?: true; mode?: 'read' | 'write' } = {}) =>
  mintScopedToken(pair.privateKey, {
    repo,
    mode: 'write',
    iat: now - 10,
    exp: now + 600,
    ...extra,
  })

let server: ReturnType<typeof Bun.serve>
let open: ReturnType<typeof Bun.serve>
/** A merge route whose ops were not handed the setting: only the hooks hold it. */
let hooksOnly: ReturnType<typeof Bun.serve>
let scratch: string
let storeDir: string
let reposDir: string
let store: FileStore
let counter = 0

/** `alpha<n>` has `main` and `release` protected; `beta<n>` has nothing protected. */
let repo: string
let other: string
const SETTING = Array.from({ length: 40 }, (_, i) => `alpha${i}:main,alpha${i}:release`).join(',')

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

const remote = (name: string, credential: string | null, port = server.port) =>
  `http://${credential === null ? '' : `walgit:${credential}@`}127.0.0.1:${port}/${name}.git`

const refs = async (name: string) => (await loadIndex(store, name)).index.refs

async function commit(dir: string, body: string): Promise<string> {
  fs.writeFileSync(path.join(dir, 'README'), body)
  await git(dir, 'add', 'README')
  await git(dir, 'commit', '--quiet', '-m', body.trim())
  return (await git(dir, 'rev-parse', 'HEAD')).out.trim()
}

/** A repository whose `main` the admin credential put there, and a clone one commit ahead of it. */
async function prepared(name: string): Promise<{ dir: string; base: string; next: string }> {
  const dir = path.join(scratch, `${name}-work-${counter}`)
  fs.mkdirSync(dir)
  await git(dir, 'init', '-q', '-b', 'main')
  const base = await commit(dir, 'base\n')
  const seeded = await git(dir, 'push', '-q', remote(name, ADMIN), 'main')
  if (seeded.status !== 0) throw new Error(seeded.out)
  const next = await commit(dir, 'next\n')
  return { dir, base, next }
}

/** A commit that does not descend from `main`, to force with. */
async function diverged(dir: string): Promise<string> {
  await git(dir, 'checkout', '-q', '--orphan', 'elsewhere')
  return commit(dir, 'rewritten\n')
}

const withSetting = async <T>(value: string | undefined, run: () => Promise<T>): Promise<T> => {
  const before = process.env.WALGIT_PROTECTED_BRANCHES
  if (value === undefined) delete process.env.WALGIT_PROTECTED_BRANCHES
  else process.env.WALGIT_PROTECTED_BRANCHES = value
  try {
    return await run()
  } finally {
    process.env.WALGIT_PROTECTED_BRANCHES = before
  }
}

beforeAll(() => {
  reposDir = fs.mkdtempSync(path.join(os.tmpdir(), 'walgit-protected-repos-'))
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'walgit-protected-store-'))
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'walgit-protected-work-'))
  store = new FileStore(storeDir)
  // The hooks are spawned by git, not by us: this is how they find both.
  process.env.WALGIT_STORE_DIR = storeDir
  process.env.WALGIT_PROTECTED_BRANCHES = SETTING

  const ops = {
    store,
    ensureRepo: ensureBareRepo,
    syncRepo: (r: Parameters<typeof ensureBareRepo>[0]) => syncRepo(store, r),
  }
  const handlerFor = (opts: { public?: boolean; mergeKnowsSetting?: boolean } = {}) =>
    createHttpHandler({
      reposDir,
      tokens: [ADMIN],
      public: opts.public ?? false,
      scopedTokenKeys: PUBLIC_KEY,
      ensureRepo: ensureBareRepo,
      syncRepo: ops.syncRepo,
      runBackend: runGitHttpBackend,
      capabilities: capabilitiesFrom({ WALGIT_MERGE: '1', WALGIT_ADMIN: '1' }),
      admin: createAdminOps({ ...ops, graceMs: 0 }),
      merge: createMergeOps({
        ...ops,
        signerLists: false,
        protectedBranches: opts.mergeKnowsSetting === false ? null : protectedBranchesFrom(SETTING),
      }),
    })
  server = Bun.serve({ port: 0, idleTimeout: 0, fetch: handlerFor() })
  open = Bun.serve({ port: 0, idleTimeout: 0, fetch: handlerFor({ public: true }) })
  hooksOnly = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: handlerFor({ mergeKnowsSetting: false }),
  })
})

beforeEach(() => {
  counter += 1
  repo = `alpha${counter}`
  other = `beta${counter}`
})

afterAll(() => {
  server.stop(true)
  open.stop(true)
  hooksOnly.stop(true)
  delete process.env.WALGIT_STORE_DIR
  delete process.env.WALGIT_PROTECTED_BRANCHES
  for (const dir of [reposDir, storeDir, scratch]) fs.rmSync(dir, { recursive: true, force: true })
})

describe('an ordinary write key', () => {
  test('cannot update a protected branch, and is told what to do instead', async () => {
    const { dir, base } = await prepared(repo)
    const pushed = await git(dir, 'push', remote(repo, await key(repo)), 'main')

    expect(pushed.status).not.toBe(0)
    expect(pushed.out).toContain(`"main" is a protected branch of "${repo}"`)
    expect(pushed.out).toContain('Push a branch of your own')
    expect((await refs(repo))['refs/heads/main']).toBe(base)
  }, 30_000)

  test('cannot force it', async () => {
    const { dir, base } = await prepared(repo)
    const rewritten = await diverged(dir)
    const pushed = await git(dir, 'push', '-f', remote(repo, await key(repo)), `${rewritten}:main`)

    expect(pushed.status).not.toBe(0)
    expect(pushed.out).toContain('protected branch')
    expect((await refs(repo))['refs/heads/main']).toBe(base)
  }, 30_000)

  test('cannot delete it', async () => {
    const { dir, base } = await prepared(repo)
    await git(dir, 'push', '-q', remote(repo, ADMIN), `${base}:refs/heads/release`)
    const pushed = await git(dir, 'push', remote(repo, await key(repo)), ':release')

    expect(pushed.status).not.toBe(0)
    expect(pushed.out).toContain('"release" is a protected branch')
    expect((await refs(repo))['refs/heads/release']).toBe(base)
  }, 30_000)

  test('cannot create it', async () => {
    const { dir, next } = await prepared(repo)
    const pushed = await git(
      dir,
      'push',
      remote(repo, await key(repo)),
      `${next}:refs/heads/release`,
    )

    expect(pushed.status).not.toBe(0)
    expect(pushed.out).toContain('"release" is a protected branch')
    expect((await refs(repo))['refs/heads/release']).toBeUndefined()
  }, 30_000)

  test('cannot create it on the first push of the repository either', async () => {
    const dir = path.join(scratch, `${repo}-first`)
    fs.mkdirSync(dir)
    await git(dir, 'init', '-q', '-b', 'main')
    await commit(dir, 'first\n')
    const pushed = await git(dir, 'push', remote(repo, await key(repo)), 'main')

    expect(pushed.status).not.toBe(0)
    expect((await loadIndex(store, repo)).etag).toBeNull()
  }, 30_000)

  test('creates, forces and deletes a branch of its own, and tags', async () => {
    const { dir, next } = await prepared(repo)
    const ordinary = remote(repo, await key(repo))

    expect((await git(dir, 'push', ordinary, `${next}:refs/heads/topic`)).status).toBe(0)
    const rewritten = await diverged(dir)
    expect((await git(dir, 'push', '-f', ordinary, `${rewritten}:refs/heads/topic`)).status).toBe(0)
    expect((await git(dir, 'push', ordinary, `${next}:refs/tags/main`)).status).toBe(0)
    expect((await git(dir, 'push', ordinary, `${next}:refs/heads/main-2`)).status).toBe(0)
    expect((await git(dir, 'push', ordinary, ':topic')).status).toBe(0)
  }, 30_000)

  test('has a push of several refs with one protected refused whole', async () => {
    const { dir, base, next } = await prepared(repo)
    const pushed = await git(
      dir,
      'push',
      remote(repo, await key(repo)),
      `${next}:refs/heads/topic`,
      `${next}:refs/heads/main`,
    )

    expect(pushed.status).not.toBe(0)
    expect(pushed.out).toContain('Nothing in this push was applied')
    expect(await refs(repo)).toEqual({ 'refs/heads/main': base })
  }, 30_000)

  test('moves the main of a repository that protects nothing', async () => {
    const { dir, next } = await prepared(other)

    expect((await git(dir, 'push', remote(other, await key(other)), 'main')).status).toBe(0)
    expect((await refs(other))['refs/heads/main']).toBe(next)
  }, 30_000)

  test('cannot be given the permission by the process environment', async () => {
    const { dir, base } = await prepared(repo)
    process.env.WALGIT_MOVE_PROTECTED = '1'
    try {
      const pushed = await git(dir, 'push', remote(repo, await key(repo)), 'main')
      expect(pushed.status).not.toBe(0)
      expect((await refs(repo))['refs/heads/main']).toBe(base)
    } finally {
      delete process.env.WALGIT_MOVE_PROTECTED
    }
  }, 30_000)
})

describe('who may move a protected branch', () => {
  test('a key that says so: update, force, create and delete', async () => {
    const { dir, base, next } = await prepared(repo)
    const mover = remote(repo, await key(repo, { move_protected: true }))

    expect((await git(dir, 'push', mover, 'main')).status).toBe(0)
    expect((await refs(repo))['refs/heads/main']).toBe(next)
    expect((await git(dir, 'push', mover, `${base}:refs/heads/release`)).status).toBe(0)
    expect((await git(dir, 'push', mover, ':release')).status).toBe(0)
    const rewritten = await diverged(dir)
    expect((await git(dir, 'push', '-f', mover, `${rewritten}:refs/heads/main`)).status).toBe(0)
    expect((await refs(repo))['refs/heads/main']).toBe(rewritten)
  }, 30_000)

  test('a key that says so for one repository opens no other', async () => {
    const { dir, base } = await prepared(repo)
    const pushed = await git(
      dir,
      'push',
      remote(repo, await key(other, { move_protected: true })),
      'main',
    )

    expect(pushed.status).not.toBe(0)
    expect((await refs(repo))['refs/heads/main']).toBe(base)
  }, 30_000)

  test('a read key that says so still cannot push', async () => {
    const { dir, base } = await prepared(repo)
    const reader = await key(repo, { mode: 'read', move_protected: true })

    expect((await git(dir, 'push', remote(repo, reader), 'main')).status).not.toBe(0)
    expect((await refs(repo))['refs/heads/main']).toBe(base)
  }, 30_000)

  test('the admin credential', async () => {
    const { dir, next } = await prepared(repo)

    expect((await git(dir, 'push', remote(repo, ADMIN), 'main')).status).toBe(0)
    expect((await refs(repo))['refs/heads/main']).toBe(next)
  }, 30_000)

  test('on a public deployment, nobody anonymous; the key and the admin still', async () => {
    const { dir, base, next } = await prepared(repo)
    // git sends a URL's credential only when it is challenged, which a public
    // deployment never does, so the holder of one sends it as a header.
    const as = (credential: string) => [
      '-c',
      `http.extraHeader=Authorization: Bearer ${credential}`,
      'push',
      remote(repo, null, open.port),
    ]

    const anonymous = await git(dir, 'push', remote(repo, null, open.port), 'main')
    expect(anonymous.status).not.toBe(0)
    expect(anonymous.out).toContain('protected branch')
    expect((await git(dir, ...as('not-the-token'), 'main')).status).not.toBe(0)
    expect((await git(dir, ...as(await key(repo)), 'main')).status).not.toBe(0)
    expect((await refs(repo))['refs/heads/main']).toBe(base)
    expect(
      (await git(dir, 'push', remote(repo, null, open.port), `${next}:refs/heads/topic`)).status,
    ).toBe(0)

    expect((await git(dir, ...as(await key(repo, { move_protected: true })), 'main')).status).toBe(
      0,
    )
    expect((await refs(repo))['refs/heads/main']).toBe(next)
    expect(
      (await git(dir, '-c', 'push.default=nothing', ...as(ADMIN), `+${base}:refs/heads/main`))
        .status,
    ).toBe(0)
    expect((await refs(repo))['refs/heads/main']).toBe(base)
  }, 30_000)
})

describe('with the setting unset', () => {
  test('an ordinary write key updates, forces, deletes and creates any branch', async () => {
    const { dir, base, next } = await prepared(repo)
    const ordinary = remote(repo, await key(repo))

    await withSetting(undefined, async () => {
      expect((await git(dir, 'push', ordinary, 'main')).status).toBe(0)
      expect((await git(dir, 'push', '-f', ordinary, `${base}:refs/heads/main`)).status).toBe(0)
      expect((await git(dir, 'push', ordinary, `${next}:refs/heads/release`)).status).toBe(0)
      expect((await git(dir, 'push', ordinary, ':release')).status).toBe(0)
    })
    expect((await refs(repo))['refs/heads/main']).toBe(base)
  }, 30_000)
})

describe('the merge route', () => {
  const merge = (name: string, target: string, expected: string, credential: string, on = server) =>
    fetch(`http://127.0.0.1:${on.port}${MERGE_PATH}?repo=${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
      body: JSON.stringify({ source: 'topic', target, method: 'fast-forward', expected }),
    })

  /** `main` and `other` at the base, `topic` one commit ahead of both. */
  async function mergeable(name: string) {
    const { dir, base, next } = await prepared(name)
    const pushed = await git(
      dir,
      'push',
      remote(name, ADMIN),
      `${next}:refs/heads/topic`,
      `${base}:refs/heads/other`,
    )
    if (pushed.status !== 0) throw new Error(pushed.out)
    return { base, next }
  }

  test('refuses an ordinary write key a protected target, and writes nothing', async () => {
    const { base } = await mergeable(repo)
    const before = await loadIndex(store, repo)
    const res = await merge(repo, 'main', base, await key(repo))

    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: string; message: string }
    expect(body.error).toBe('protected')
    expect(body.message).toContain(`"main" is a protected branch of "${repo}"`)
    expect((await loadIndex(store, repo)).etag).toBe(before.etag)
  }, 30_000)

  test('merges for an ordinary write key into a branch that is not', async () => {
    const { base, next } = await mergeable(repo)

    expect((await merge(repo, 'other', base, await key(repo))).status).toBe(200)
    expect((await refs(repo))['refs/heads/other']).toBe(next)
  }, 30_000)

  test('merges into a protected branch for a key that says so', async () => {
    const { base, next } = await mergeable(repo)
    const res = await merge(repo, 'main', base, await key(repo, { move_protected: true }))

    expect(res.status).toBe(200)
    expect((await refs(repo))['refs/heads/main']).toBe(next)
  }, 30_000)

  test('merges into a protected branch for the admin credential', async () => {
    const { base, next } = await mergeable(repo)

    expect((await merge(repo, 'main', base, ADMIN)).status).toBe(200)
    expect((await refs(repo))['refs/heads/main']).toBe(next)
  }, 30_000)

  test('is held to the rule by the push it makes, whatever the process environment says', async () => {
    const { base } = await mergeable(repo)
    process.env.WALGIT_MOVE_PROTECTED = '1'
    try {
      const res = await merge(repo, 'main', base, await key(repo), hooksOnly)
      expect(res.status).toBe(422)
      expect(((await res.json()) as { message: string }).message).toContain('protected branch')
      expect((await refs(repo))['refs/heads/main']).toBe(base)
    } finally {
      delete process.env.WALGIT_MOVE_PROTECTED
    }
  }, 30_000)

  test('carries the permission to the push it makes', async () => {
    const { base, next } = await mergeable(repo)
    const mover = await key(repo, { move_protected: true })

    expect((await merge(repo, 'main', base, mover, hooksOnly)).status).toBe(200)
    expect((await refs(repo))['refs/heads/main']).toBe(next)
  }, 30_000)
})

describe('the admin routes', () => {
  const admin = (method: string, name: string, credential: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${server.port}/_walgit/admin/repos/${name}`, {
      method,
      headers: {
        authorization: `Bearer ${credential}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })

  test('seed a protected branch with the admin credential', async () => {
    const res = await admin('POST', repo, ADMIN, {
      branch: 'main',
      message: 'seed',
      author: { name: 'Test', email: 'test@example.test' },
      files: { README: 'seeded\n' },
    })

    expect(res.status).toBe(201)
    expect((await refs(repo))['refs/heads/main']).toBeDefined()
  }, 30_000)

  test('give a scoped token no way to delete the repository, whatever it says', async () => {
    const { base } = await prepared(repo)
    const res = await admin('DELETE', repo, await key(repo, { move_protected: true }))

    expect(res.status).toBe(403)
    expect((await refs(repo))['refs/heads/main']).toBe(base)
  }, 30_000)
})

describe('a malformed setting protects more than it names', () => {
  /** May an ordinary write key still push each of these, under `setting`? */
  async function reach(setting: string) {
    const mine = await prepared(repo)
    const theirs = await prepared(other)
    return withSetting(setting, async () => {
      const at = async (name: string, dir: string, ref: string) => {
        const pushed = await git(dir, 'push', remote(name, await key(name)), `main:${ref}`)
        if (pushed.status === 0) return 'open'
        return pushed.out.includes('cannot read its list of protected branches')
          ? 'protected'
          : pushed.out
      }
      return {
        main: await at(repo, mine.dir, 'refs/heads/main'),
        topic: await at(repo, mine.dir, 'refs/heads/topic'),
        other: await at(other, theirs.dir, 'refs/heads/main'),
      }
    })
  }

  test('an unreadable branch: every branch of that repository, and says so', async () => {
    expect(await reach(`${repo}:*`)).toEqual({
      main: 'protected',
      topic: 'protected',
      other: 'open',
    })
  }, 30_000)

  test('an unreadable repository: every branch of every repository', async () => {
    expect(await reach(repo)).toEqual({
      main: 'protected',
      topic: 'protected',
      other: 'protected',
    })
  }, 30_000)

  test('still lets the key that says so and the admin credential through', async () => {
    const { dir, base, next } = await prepared(repo)
    await withSetting('oops', async () => {
      const mover = remote(repo, await key(repo, { move_protected: true }))
      expect((await git(dir, 'push', mover, 'main')).status).toBe(0)
      expect((await refs(repo))['refs/heads/main']).toBe(next)
      expect((await git(dir, 'push', '-f', remote(repo, ADMIN), `${base}:main`)).status).toBe(0)
    })
    expect((await refs(repo))['refs/heads/main']).toBe(base)
  }, 30_000)
})

describe('reading the setting', () => {
  test('is off when unset or blank', () => {
    expect(protectedBranchesFrom(undefined)).toBeNull()
    expect(protectedBranchesFrom('')).toBeNull()
    expect(protectedBranchesFrom('  \n ')).toBeNull()
  })

  test('takes exact names, separated by commas or whitespace', () => {
    const read = protectedBranchesFrom('alpha:main, alpha.git:release/1.0\nbeta:main,')!

    expect(read.errors).toEqual([])
    expect(read.summary).toBe('alpha:main,alpha:release/1.0,beta:main')
    expect(read.reasonFor('alpha', 'refs/heads/main')).toBe('listed')
    expect(read.reasonFor('alpha', 'refs/heads/release/1.0')).toBe('listed')
    expect(read.reasonFor('alpha', 'refs/heads/release')).toBeNull()
    expect(read.reasonFor('alpha', 'refs/heads/mainline')).toBeNull()
    expect(read.reasonFor('alpha', 'refs/tags/main')).toBeNull()
    expect(read.reasonFor('gamma', 'refs/heads/main')).toBeNull()
  })

  for (const [name, setting] of [
    ['a full ref', 'alpha:refs/heads/main'],
    ['a ref short of its `refs/`', 'alpha:heads/main'],
    ['a closing bracket', 'alpha:main]'],
    ['a closing parenthesis', 'alpha:main)'],
    ['a closing brace', 'alpha:main}'],
    ['a closing angle bracket', 'alpha:main>'],
    ['no branch', 'alpha:'],
    ['a pattern', 'alpha:*'],
    ['HEAD', 'alpha:HEAD'],
    ['a semicolon', 'alpha:main;release'],
    ['a quote', "alpha:main'"],
    ['a name git refuses', 'alpha:ma..in'],
  ] as const) {
    test(`${name}: every branch of that repository`, () => {
      const read = protectedBranchesFrom(setting)!

      expect(read.errors).toHaveLength(1)
      expect(read.summary).toBe('alpha:*')
      expect(read.reasonFor('alpha', 'refs/heads/anything')).toBe('malformed')
      expect(read.reasonFor('alpha', 'refs/tags/v1')).toBeNull()
      expect(read.reasonFor('beta', 'refs/heads/main')).toBeNull()
    })
  }

  for (const [name, setting] of [
    ['a repository with no branch named', 'alpha'],
    ['a slash for the colon', 'alpha/main'],
    ['a space after the colon', 'alpha: main'],
    ['two colons', 'alpha:main:release'],
    ['a semicolon between entries', 'alpha:main;beta:main'],
    ['a pattern for a repository', '*:main'],
    ['a repository name that still ends in .git', 'alpha.git.git:main'],
    ['an empty repository', ':main'],
    ['quotes around the value', '"alpha:main"'],
    ['nothing but separators', ' , '],
  ] as const) {
    test(`${name}: every branch of every repository`, () => {
      const read = protectedBranchesFrom(setting)!

      expect(read.errors.length).toBeGreaterThan(0)
      expect(read.reasonFor('gamma', 'refs/heads/anything')).toBe('malformed')
      expect(read.reasonFor('gamma', 'refs/tags/v1')).toBeNull()
    })
  }

  test('keeps what it could read beside what it could not, and says what that costs', () => {
    const read = protectedBranchesFrom('alpha:main,beta:*,oops')!

    expect(read.errors).toHaveLength(2)
    expect(read.errors[0]).toContain('"beta:*"')
    expect(read.errors[0]).toContain('EVERY branch of "beta"')
    expect(read.errors[1]).toContain('EVERY branch of EVERY repository')
    expect(read.summary).toBe('*:*,beta:*,alpha:main')
    expect(read.reasonFor('alpha', 'refs/heads/main')).toBe('listed')
  })
})
