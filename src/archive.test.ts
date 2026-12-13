/**
 * The archive: one commit's tree as a `tar.gz`, read off the Cache.
 *
 * Real git against a real repository, as `compare.test.ts` does, because the
 * property under test is what `git archive` actually writes: no wrapper
 * folder, the commit's own tree and nothing else. The handler is asked through
 * `createHttpHandler`, the seam every gate lives behind, so the access matrix
 * and the bounds are asked of the code a deployment runs.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { capabilitiesFrom } from '../shared/capabilities'
import { BROWSE_PATH } from '../shared/protocol'
import { base64UrlEncode, mintScopedToken, type ScopedClaims } from '../shared/scoped-token'
import { archiveRefusal, archiveRev } from './browse'
import { git } from './git'
import {
  createHttpHandler,
  DEFAULT_MAX_ARCHIVE_BYTES,
  type BrowseReads,
  type HttpHandlerDeps,
} from './http'

let work = ''
let gitDir = ''
const oids: Record<string, string> = {}

function commit(message: string): string {
  git(['-C', work, 'add', '-A'])
  git([
    '-C',
    work,
    '-c',
    'user.email=walgit@example.test',
    '-c',
    'user.name=walgit',
    'commit',
    '--quiet',
    '-m',
    message,
  ])
  return git(['rev-parse', 'HEAD'], { gitDir }).stdout.trim()
}

const write = (name: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(work, name)), { recursive: true })
  fs.writeFileSync(path.join(work, name), content)
}

/** The entry names a gzipped tarball holds, as `tar` lists them. */
function entries(bytes: Uint8Array): string[] {
  const res = spawnSync('tar', ['-tzf', '-'], { input: bytes })
  if (res.status !== 0) throw new Error(`tar refused the archive: ${res.stderr}`)
  return res.stdout
    .toString('utf8')
    .split('\n')
    .filter((line) => line !== '')
    .toSorted()
}

/** One file's content out of a gzipped tarball. */
function extract(bytes: Uint8Array, name: string): string {
  const res = spawnSync('tar', ['-xzOf', '-', name], { input: bytes })
  if (res.status !== 0) throw new Error(`tar could not extract ${name}: ${res.stderr}`)
  return res.stdout.toString('utf8')
}

beforeAll(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'walgit-archive-'))
  gitDir = path.join(work, '.git')
  git(['init', '--quiet', '--initial-branch=main', work])
  write('README.md', 'first\n')
  write('src/app.ts', 'export const v = 1\n')
  oids.first = commit('first')
  write('README.md', 'second\n')
  write('public/index.html', '<h1>hi</h1>\n')
  oids.second = commit('second')
  git([
    '-C',
    work,
    '-c',
    'user.email=walgit@example.test',
    '-c',
    'user.name=walgit',
    'tag',
    '-a',
    '-m',
    'annotated',
    'v1',
    oids.first!,
  ])
  oids.tag = git(['rev-parse', 'v1'], { gitDir }).stdout.trim()
})

afterAll(() => fs.rmSync(work, { recursive: true, force: true }))

const LIMITS = { maxBytes: DEFAULT_MAX_ARCHIVE_BYTES, timeoutMs: 10_000 }

function archived(result: Awaited<ReturnType<typeof archiveRev>>) {
  if (result === null || typeof result === 'string' || 'refused' in result) {
    throw new Error(`expected an archive, got ${JSON.stringify(result)}`)
  }
  return result
}

/**
 * A commit whose tree is written entry by entry, with no check: what a client
 * that builds objects by hand can push, since walgit does not fsck a push.
 */
function commitOfRawTree(entries: [mode: string, name: string, oid: string][]): string {
  const raw = Buffer.concat(
    entries.map(([mode, name, oid]) =>
      Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(oid, 'hex')]),
    ),
  )
  const made = spawnSync('git', ['hash-object', '-t', 'tree', '-w', '--literally', '--stdin'], {
    input: raw,
    env: { ...process.env, GIT_DIR: gitDir },
  })
  const tree = made.stdout.toString('utf8').trim()
  if (made.status !== 0 || tree === '') throw new Error(`no tree: ${made.stderr}`)
  const committed = spawnSync('git', ['commit-tree', tree, '-m', 'by hand'], {
    env: {
      ...process.env,
      GIT_DIR: gitDir,
      GIT_AUTHOR_NAME: 'walgit',
      GIT_AUTHOR_EMAIL: 'walgit@example.test',
      GIT_COMMITTER_NAME: 'walgit',
      GIT_COMMITTER_EMAIL: 'walgit@example.test',
    },
  })
  const oid = committed.stdout.toString('utf8').trim()
  if (committed.status !== 0 || oid === '') throw new Error(`no commit: ${committed.stderr}`)
  return oid
}

const blobOf = (content: string) =>
  spawnSync('git', ['hash-object', '-w', '--stdin'], {
    input: content,
    env: { ...process.env, GIT_DIR: gitDir },
  })
    .stdout.toString('utf8')
    .trim()

const treeOf = (commit: string) => git(['rev-parse', `${commit}^{tree}`], { gitDir }).stdout.trim()

describe('archiveRev', () => {
  test("is the commit's tree with no wrapper folder", async () => {
    const result = archived(await archiveRev(gitDir, oids.second!, LIMITS))
    expect(result.commit).toBe(oids.second!)
    const names = entries(result.bytes).filter((name) => !name.endsWith('/'))
    expect(names).toEqual(['README.md', 'public/index.html', 'src/app.ts'])
    expect(extract(result.bytes, 'README.md')).toBe('second\n')
  })

  test('an older commit archives as it was, not as the branch is now', async () => {
    const result = archived(await archiveRev(gitDir, oids.first!, LIMITS))
    expect(entries(result.bytes).filter((name) => !name.endsWith('/'))).toEqual([
      'README.md',
      'src/app.ts',
    ])
    expect(extract(result.bytes, 'README.md')).toBe('first\n')
  })

  test('an annotated tag is peeled to the commit it names', async () => {
    const result = archived(await archiveRev(gitDir, oids.tag!, LIMITS))
    expect(result.commit).toBe(oids.first!)
  })

  test('an oid the Cache does not hold is null', async () => {
    expect(await archiveRev(gitDir, 'f'.repeat(40), LIMITS)).toBeNull()
  })

  test('past the byte cap it is too large, never a cut-off tarball', async () => {
    expect(await archiveRev(gitDir, oids.second!, { maxBytes: 16, timeoutMs: 10_000 })).toBe(
      'too-large',
    )
  })
})

// ── At the front door ───────────────────────────────────────────────────────

const NOW_MS = Date.UTC(2026, 10, 11, 12, 0, 0)
const NOW = NOW_MS / 1000

const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
  'sign',
  'verify',
])) as CryptoKeyPair
const PUBLIC_KEY = base64UrlEncode(
  new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)),
)
const token = (over: Partial<ScopedClaims> = {}) =>
  mintScopedToken(pair.privateKey, {
    repo: 'alpha',
    mode: 'read',
    iat: NOW - 10,
    exp: NOW + 600,
    ...over,
  })

function reads(over: Partial<BrowseReads> = {}): BrowseReads {
  return {
    readIndex: async (repoId) =>
      repoId === 'nobody'
        ? null
        : {
            refs: {
              'refs/heads/main': oids.second!,
              'refs/tags/v1': oids.tag!,
            },
            lastPush: null,
          },
    listTree: async () => [],
    statBlob: async () => null,
    readBlob: async () => null,
    listCommits: async () => [],
    // The real reader, on the fixture, whatever repository was named.
    archive: (_repo, rev, limits) => archiveRev(gitDir, rev, limits),
    ...over,
  }
}

function deployment(
  opts: { public?: boolean; web?: boolean; overrides?: Partial<HttpHandlerDeps> } = {},
) {
  const created: string[] = []
  const handler = createHttpHandler({
    reposDir: '/srv/repos',
    tokens: opts.public === false ? ['admin-token'] : [],
    public: opts.public ?? true,
    capabilities: capabilitiesFrom(opts.web === false ? {} : { WALGIT_WEB: '1' }),
    scopedTokenKeys: PUBLIC_KEY,
    tokenNow: () => NOW_MS,
    ensureRepo: (repo) => {
      created.push(repo.repoId)
      return repo
    },
    runBackend: async () => new Response('backend ran'),
    browse: reads(),
    ...opts.overrides,
  })
  const ask = (query: string, init: { credential?: string; address?: string } = {}) =>
    handler(
      new Request(`https://walgit.test${BROWSE_PATH}${query}`, {
        headers: {
          ...(init.credential ? { authorization: `Bearer ${init.credential}` } : {}),
          ...(init.address ? { 'cf-connecting-ip': init.address } : {}),
        },
      }),
    )
  return { ask, created }
}

const ARCHIVE = () => `?repo=alpha&op=archive&ref=${oids.second!}`

describe('GET /_walgit/browse?op=archive', () => {
  test('answers a tar.gz of the commit, naming the commit it archived', async () => {
    const res = await deployment().ask(ARCHIVE())
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/gzip')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('x-walgit-commit')).toBe(oids.second!)
    const bytes = new Uint8Array(await res.arrayBuffer())
    expect(res.headers.get('content-length')).toBe(String(bytes.byteLength))
    expect(entries(bytes)).toContain('src/app.ts')
  })

  test('takes a branch or a tag the way every browse ref does, peeled', async () => {
    const { ask } = deployment()
    const byBranch = await ask('?repo=alpha&op=archive&ref=main')
    expect(byBranch.headers.get('x-walgit-commit')).toBe(oids.second!)
    const byTag = await ask('?repo=alpha&op=archive&ref=refs/tags/v1')
    expect(byTag.headers.get('x-walgit-commit')).toBe(oids.first!)
  })

  test('an archive that names no ref is a 400', async () => {
    expect((await deployment().ask('?repo=alpha&op=archive')).status).toBe(400)
  })

  test('an unknown ref is 404, and the Cache is never touched', async () => {
    const { ask, created } = deployment()
    expect((await ask('?repo=alpha&op=archive&ref=nope')).status).toBe(404)
    expect((await ask('?repo=alpha&op=archive&ref=HEAD~1')).status).toBe(404)
    expect(created).toEqual([])
  })

  test('a full oid the Cache does not hold is 404', async () => {
    expect((await deployment().ask(`?repo=alpha&op=archive&ref=${'f'.repeat(40)}`)).status).toBe(
      404,
    )
  })

  test('a name nobody has pushed to is 404, and nothing is created', async () => {
    const { ask, created } = deployment()
    expect((await ask(`?repo=nobody&op=archive&ref=${oids.second!}`)).status).toBe(404)
    expect(created).toEqual([])
  })

  test('past WALGIT_MAX_ARCHIVE_BYTES it is a 413 that says so', async () => {
    const { ask } = deployment({ overrides: { maxArchiveBytes: 16 } })
    const res = await ask(ARCHIVE())
    expect(res.status).toBe(413)
    expect(await res.text()).toContain('larger than 16 bytes')
  })

  test('an archive that runs out of time, or that git fails to build, is a retryable 503', async () => {
    for (const outcome of ['timed-out', 'failed'] as const) {
      const { ask } = deployment({
        overrides: { browse: reads({ archive: async () => outcome }) },
      })
      expect((await ask(ARCHIVE())).status).toBe(503)
    }
  })

  test('does not exist when WALGIT_WEB is off, like every browse read', async () => {
    expect((await deployment({ web: false }).ask(ARCHIVE())).status).toBe(404)
  })

  test('does not exist where no archive reader is wired', async () => {
    const { ask } = deployment({
      overrides: { browse: reads({ archive: undefined }) },
    })
    expect((await ask(ARCHIVE())).status).toBe(404)
  })
})

describe('who may archive', () => {
  test('a read or write token for the repository may', async () => {
    const { ask } = deployment({ public: false })
    for (const mode of ['read', 'write'] as const) {
      const res = await ask(ARCHIVE(), { credential: await token({ mode }) })
      expect(res.status).toBe(200)
    }
  })

  test("another repository's token is a 403", async () => {
    const { ask } = deployment({ public: false })
    const res = await ask(ARCHIVE(), { credential: await token({ repo: 'beta' }) })
    expect(res.status).toBe(403)
  })

  test('a token-gated deployment demands a credential; the admin token may', async () => {
    const { ask } = deployment({ public: false })
    expect((await ask(ARCHIVE())).status).toBe(401)
    expect((await ask(ARCHIVE(), { credential: 'admin-token' })).status).toBe(200)
  })
})

describe('archives are bounded in flight', () => {
  test('one source holds one slot; the next is a retryable 429, and the slot comes back', async () => {
    let finish: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      finish = resolve
    })
    let started = 0
    const { ask } = deployment({
      overrides: {
        browse: reads({
          archive: async (_repo, rev, limits) => {
            started += 1
            await held
            return archiveRev(gitDir, rev, limits)
          },
        }),
      },
    })

    const first = ask(ARCHIVE(), { address: '203.0.113.1' })
    await Bun.sleep(50)
    expect(started).toBe(1)
    const second = await ask(ARCHIVE(), { address: '203.0.113.1' })
    expect(second.status).toBe(429)
    expect(second.headers.get('retry-after')).toBe('5')

    // Two more sources still have room, up to the instance total of three.
    const other = ask(ARCHIVE(), { address: '203.0.113.2' })
    const another = ask(ARCHIVE(), { address: '203.0.113.3' })
    await Bun.sleep(50)
    expect(started).toBe(3)
    const fourth = await ask(ARCHIVE(), { address: '203.0.113.4' })
    expect(fourth.status).toBe(429)

    finish()
    expect((await first).status).toBe(200)
    expect((await other).status).toBe(200)
    expect((await another).status).toBe(200)
    expect((await ask(ARCHIVE(), { address: '203.0.113.1' })).status).toBe(200)
  })
})

describe('a tree that must not be unpacked is refused, not archived', () => {
  test('a symlink with an entry beneath it: the shape that writes outside the folder', async () => {
    // `a` is a link to an absolute path AND `a/passwd` exists. `git archive`
    // writes both, in that order, and an extractor that follows the link puts
    // `passwd` under whatever it points at.
    const link = blobOf('/etc')
    const inner = treeOf(commitOfRawTree([['100644', 'passwd', blobOf('written through\n')]]))
    const hostile = commitOfRawTree([
      ['120000', 'a', link],
      ['40000', 'a', inner],
    ])
    const result = await archiveRev(gitDir, hostile, LIMITS)
    expect(result).toEqual({
      refused:
        'its tree holds a symbolic link "a" and also "a/passwd" beneath it, which would unpack through the link',
    })

    const res = await deployment().ask(`?repo=alpha&op=archive&ref=${hostile}`)
    // About the tree: a 4xx nothing will retry, and no bytes of it.
    expect(res.status).toBe(422)
    expect(res.headers.get('content-type')).not.toBe('application/gzip')
    expect(await res.text()).toContain('symbolic link "a"')
  })

  test('the same shape lower in the tree is refused too', async () => {
    const inner = treeOf(commitOfRawTree([['100644', 'file', blobOf('x\n')]]))
    const nested = treeOf(
      commitOfRawTree([
        ['120000', 'link', blobOf('../..')],
        ['40000', 'link', inner],
      ]),
    )
    const hostile = commitOfRawTree([['40000', 'deep', nested]])
    expect(await archiveRev(gitDir, hostile, LIMITS)).toEqual({
      refused:
        'its tree holds a symbolic link "deep/link" and also "deep/link/file" beneath it, which would unpack through the link',
    })
  })

  test('a link and a folder that differ only by case are one name where it is unpacked', async () => {
    // Two paths to git, one on a disk that ignores case (the default on
    // macOS): there `a/passwd` is written into whatever `A` points at.
    const inner = treeOf(commitOfRawTree([['100644', 'passwd', blobOf('written through\n')]]))
    const hostile = commitOfRawTree([
      ['120000', 'A', blobOf('/etc')],
      ['40000', 'a', inner],
    ])
    expect(await archiveRev(gitDir, hostile, LIMITS)).toEqual({
      refused:
        'its tree holds a symbolic link "A" and also "a/passwd" beneath it (the same name on a disk that ignores case or Unicode form), which would unpack through the link',
    })
    const res = await deployment().ask(`?repo=alpha&op=archive&ref=${hostile}`)
    expect(res.status).toBe(422)
    expect(await res.text()).toContain('ignores case')

    // Lower in the tree, and with the case differing in a folder above the link.
    const nested = treeOf(
      commitOfRawTree([
        ['120000', 'Current', blobOf('../..')],
        ['40000', 'current', inner],
      ]),
    )
    const deeper = commitOfRawTree([['40000', 'Docs', nested]])
    const refusal = await archiveRev(gitDir, deeper, LIMITS)
    expect(refusal).toEqual({
      refused: expect.stringContaining('"Docs/Current" and also "Docs/current/passwd" beneath it'),
    })
  })

  test('a composed and a decomposed spelling of one name clash the same way', async () => {
    // "é" as one code point and as "e" plus a combining accent: different
    // bytes in the tree, the same file on a disk that normalises names.
    const composed = 'caf\u00e9'
    const decomposed = 'cafe\u0301'
    expect(composed).not.toBe(decomposed)
    const inner = treeOf(commitOfRawTree([['100644', 'passwd', blobOf('written through\n')]]))
    for (const [link, folder] of [
      [composed, decomposed],
      [decomposed, composed],
    ] as const) {
      const hostile = commitOfRawTree(
        [
          ['120000', link, blobOf('/etc')],
          ['40000', folder, inner],
        ].toSorted((x, y) => Buffer.compare(Buffer.from(x[1]!), Buffer.from(y[1]!))) as [
          string,
          string,
          string,
        ][],
      )
      const result = await archiveRev(gitDir, hostile, LIMITS)
      expect(result).toEqual({
        refused: `its tree holds a symbolic link ${JSON.stringify(link)} and also ${JSON.stringify(`${folder}/passwd`)} beneath it (the same name on a disk that ignores case or Unicode form), which would unpack through the link`,
      })
      expect((await deployment().ask(`?repo=alpha&op=archive&ref=${hostile}`)).status).toBe(422)
    }
  })

  test("a second entry under a link's own name is written through it too", async () => {
    const file = blobOf('written through\n')
    // The very same name twice, which a hand-built tree can hold.
    const twice = commitOfRawTree([
      ['120000', 'a', blobOf('/etc/passwd')],
      ['100644', 'a', file],
    ])
    expect(await archiveRev(gitDir, twice, LIMITS)).toEqual({
      refused:
        'its tree holds a symbolic link "a" and also "a" beside it under the same name, which would unpack through the link',
    })
    // And the same name to a disk that ignores case, in either order.
    for (const [first, second] of [
      [
        ['120000', 'Makefile', blobOf('/etc/passwd')],
        ['100644', 'makefile', file],
      ],
      [
        ['100644', 'Makefile', file],
        ['120000', 'makefile', blobOf('/etc/passwd')],
      ],
      [
        ['120000', 'Makefile', blobOf('/etc/passwd')],
        ['120000', 'makefile', blobOf('/etc/shadow')],
      ],
    ] as [string, string, string][][]) {
      const hostile = commitOfRawTree([first!, second!])
      const result = await archiveRev(gitDir, hostile, LIMITS)
      expect(result).toEqual({
        refused: expect.stringContaining('beside it under the same name (the same name on a disk'),
      })
    }
  })

  test('names that only begin alike, or meet at another depth, are not a clash', async () => {
    const inner = treeOf(commitOfRawTree([['100644', 'a', blobOf('x\n')]]))
    const fine = commitOfRawTree([
      ['120000', 'A', blobOf('README.md')],
      ['100644', 'README.md', blobOf('hello\n')],
      // `ab/a`: begins like the link and holds its name one level down.
      ['40000', 'ab', inner],
      ['40000', 'b', inner],
    ])
    const result = archived(await archiveRev(gitDir, fine, LIMITS))
    expect(entries(result.bytes).filter((name) => !name.endsWith('/'))).toEqual([
      'A',
      'README.md',
      'ab/a',
      'b/a',
    ])
  })

  test('a path git will not carry is a 422 that says so, not a 503 to retry', async () => {
    const inner = treeOf(commitOfRawTree([['100644', 'passwd', blobOf('x\n')]]))
    for (const [name, mode, oid] of [
      ['..', '40000', inner],
      ['.', '40000', inner],
      ['.git', '40000', inner],
      ['.GIT', '40000', inner],
      ['x/../../y', '100644', blobOf('x\n')],
    ] as const) {
      const hostile = commitOfRawTree([[mode, name, oid]])
      const result = await archiveRev(gitDir, hostile, LIMITS)
      expect({
        name,
        refused: typeof result === 'object' && result !== null && 'refused' in result,
      }).toEqual({
        name,
        refused: true,
      })
      const res = await deployment().ask(`?repo=alpha&op=archive&ref=${hostile}`)
      expect({ name, status: res.status }).toEqual({ name, status: 422 })
      expect(await res.text()).toContain('cannot be archived')
    }
  })

  test("git's own refusal of a path is a 422 as well", async () => {
    // What the listing check does not know and git does: answered from git's
    // words, so it is still not a fault to retry.
    const { ask } = deployment({
      overrides: {
        browse: reads({
          archive: async () => ({ refused: 'its tree holds a path git will not carry' }),
        }),
      },
    })
    expect((await ask(ARCHIVE())).status).toBe(422)
  })

  test('an ordinary symlink is archived as it is stored, wherever it points', async () => {
    // Nothing is beneath it, so nothing is written through it: it is what the
    // repository holds and what a clone would check out.
    const fine = commitOfRawTree([
      ['100644', 'README.md', blobOf('hello\n')],
      ['120000', 'latest', blobOf('README.md')],
      ['120000', 'outside', blobOf('/var/log')],
      // Sorts between a link and nothing: a name that only begins like one.
      ['100644', 'latest-notes', blobOf('notes\n')],
    ])
    const result = archived(await archiveRev(gitDir, fine, LIMITS))
    expect(entries(result.bytes)).toEqual(['README.md', 'latest', 'latest-notes', 'outside'])
  })

  test('archiveRefusal reads a listing, and a normal tree passes', () => {
    const record = (mode: string, type: string, name: string) =>
      `${mode} ${type} ${'a'.repeat(40)}\t${name}\0`
    expect(
      archiveRefusal(
        record('100644', 'blob', 'README.md') +
          record('120000', 'blob', 'docs/current') +
          record('100644', 'blob', 'docs/current-notes.md') +
          record('100644', 'blob', 'docs/v1/index.md'),
      ),
    ).toBeNull()
    expect(archiveRefusal('')).toBeNull()
    expect(
      archiveRefusal(
        record('120000', 'blob', 'docs/current') + record('100644', 'blob', 'docs/current/x'),
      ),
    ).toContain('"docs/current"')
    expect(archiveRefusal(record('100644', 'blob', 'a//b'))).toContain('will not carry')
    // Letters that only meet after full case mapping are one name too: refusing
    // a tree some disk would keep apart is the safe side to err on.
    expect(
      archiveRefusal(
        record('120000', 'blob', 'stra\u00dfe') + record('100644', 'blob', 'STRASSE/x'),
      ),
    ).toContain('beneath it (the same name')
  })

  test('a client that disconnects stops its archive: the handler hands its signal on', async () => {
    const controller = new AbortController()
    let sawAbort = false
    const handler = createHttpHandler({
      reposDir: '/srv/repos',
      tokens: [],
      public: true,
      capabilities: capabilitiesFrom({ WALGIT_WEB: '1' }),
      ensureRepo: (repo) => repo,
      runBackend: async () => new Response('backend ran'),
      browse: reads({
        archive: async (_repo, rev, limits) => {
          await new Promise<void>((resolve) => {
            limits.signal!.addEventListener('abort', () => resolve(), { once: true })
            controller.abort()
          })
          sawAbort = limits.signal!.aborted
          // The real reader, with the signal it was handed: git is not run.
          return archiveRev(gitDir, rev, limits)
        },
      }),
    })
    const res = await handler(
      new Request(`https://walgit.test${BROWSE_PATH}${ARCHIVE()}`, { signal: controller.signal }),
    )
    expect(sawAbort).toBe(true)
    expect(res.status).toBe(503)
  })

  test('a client that has gone is not built an archive', async () => {
    const result = await archiveRev(gitDir, oids.second!, {
      ...LIMITS,
      signal: AbortSignal.abort(),
    })
    expect(result).toBe('timed-out')
  })
})
