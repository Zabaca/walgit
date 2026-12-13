/**
 * `op=archive` end to end: a real `git push` into a real server, then the
 * archive of what was pushed, downloaded over HTTP and unpacked by a real
 * `tar`. The browse is wired the way `src/server.ts` wires it (the Index out
 * of the log, the tarball out of the Cache), so a deploy built from this
 * answer is built from exactly the commit the push landed.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { capabilitiesFrom } from '../shared/capabilities'
import { BROWSE_PATH } from '../shared/protocol'
import { loadIndex } from '../shared/wal-index'
import { archiveRev } from './browse'
import { ensureBareRepo } from './cache'
import { runGitHttpBackend } from './git-backend'
import { createHttpHandler } from './http'
import { FileStore } from './store'
import { syncRepo } from './sync'

const TOKEN = 's3cret'
let server: ReturnType<typeof Bun.serve>
let reposDir: string
let scratch: string
let storeDir: string
let base: string

/** Async, as in `serve.e2e.test.ts`: the server answering git is this process. */
const git = async (cwd: string, ...args: string[]) => {
  const child = Bun.spawn(['git', '-c', 'credential.helper=', ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_ASKPASS: '/usr/bin/false',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { status, out: `${out}${err}`.trim() }
}

beforeAll(() => {
  reposDir = fs.mkdtempSync(path.join(os.tmpdir(), 'walgit-archive-repos-'))
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'walgit-archive-work-'))
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'walgit-archive-store-'))
  process.env.WALGIT_STORE_DIR = storeDir
  const store = new FileStore(storeDir)
  server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: createHttpHandler({
      reposDir,
      tokens: [TOKEN],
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
        archive: (repo, rev, limits) => archiveRev(repo.dir, rev, limits),
      },
    }),
  })
  base = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  server?.stop(true)
  delete process.env.WALGIT_STORE_DIR
  for (const dir of [reposDir, scratch, storeDir]) fs.rmSync(dir, { recursive: true, force: true })
})

describe('archive of a pushed commit', () => {
  test('is the pushed tree, with no wrapper folder, at the commit the push landed', async () => {
    const work = path.join(scratch, 'site')
    fs.mkdirSync(path.join(work, 'public'), { recursive: true })
    fs.writeFileSync(path.join(work, 'package.json'), '{"name":"site"}\n')
    fs.writeFileSync(path.join(work, 'public', 'index.html'), '<h1>live</h1>\n')
    expect((await git(work, 'init', '--quiet', '--initial-branch=main')).status).toBe(0)
    await git(work, 'add', '-A')
    const committed = await git(
      work,
      '-c',
      'user.email=walgit@example.test',
      '-c',
      'user.name=walgit',
      'commit',
      '--quiet',
      '-m',
      'site',
    )
    expect(committed.status).toBe(0)
    const pushed = await git(
      work,
      'push',
      '--quiet',
      `http://walgit:${TOKEN}@127.0.0.1:${server.port}/site.git`,
      'main',
    )
    expect(pushed.status).toBe(0)
    const head = (await git(work, 'rev-parse', 'HEAD')).out

    const res = await fetch(`${base}${BROWSE_PATH}?repo=site&op=archive&ref=main`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('x-walgit-commit')).toBe(head)
    const bytes = new Uint8Array(await res.arrayBuffer())

    const listed = spawnSync('tar', ['-tzf', '-'], { input: bytes })
    expect(listed.status).toBe(0)
    const names = listed.stdout
      .toString('utf8')
      .split('\n')
      .filter((name) => name !== '' && !name.endsWith('/'))
      .toSorted()
    expect(names).toEqual(['package.json', 'public/index.html'])

    const page = spawnSync('tar', ['-xzOf', '-', 'public/index.html'], { input: bytes })
    expect(page.stdout.toString('utf8')).toBe('<h1>live</h1>\n')
  })

  test('without a credential it is refused, as every read of the deployment is', async () => {
    const res = await fetch(`${base}${BROWSE_PATH}?repo=site&op=archive&ref=main`)
    expect(res.status).toBe(401)
  })
})
