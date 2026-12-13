/**
 * The push webhook over the real thing: a real `git push` into the real
 * handler, whose `post-receive` spawns the detached announcer, which POSTs to a
 * receiver listening on loopback. The receiver answers its first attempt 503,
 * so the retry is part of what a real push is shown to do.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { capabilitiesFrom } from '../shared/capabilities'
import {
  EVENT_ID_HEADER,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  verifyWebhook,
} from '../shared/webhook'
import { ensureBareRepo } from './cache'
import { DETACHED_LOG_ENV, forwardDetachedLog } from './detached-log'
import { runGitHttpBackend } from './git-backend'
import { createHttpHandler } from './http'
import { FileStore } from './store'
import { syncRepo } from './sync'

const TOKEN = 's3cret'
const SECRET = 'webhook-secret'

interface Received {
  body: string
  signature: string | null
  timestamp: string | null
  id: string | null
}

let server: ReturnType<typeof Bun.serve>
let hook: ReturnType<typeof Bun.serve>
let scratch: string
let storeDir: string
let reposDir: string
const received: Received[] = []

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
  return { status, out: `${out}${err}` }
}

beforeAll(() => {
  reposDir = fs.mkdtempSync(path.join(os.tmpdir(), 'walgit-repos-'))
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'walgit-work-'))
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'walgit-store-'))

  hook = Bun.serve({
    port: 0,
    async fetch(request) {
      received.push({
        body: await request.text(),
        signature: request.headers.get(SIGNATURE_HEADER),
        timestamp: request.headers.get(TIMESTAMP_HEADER),
        id: request.headers.get(EVENT_ID_HEADER),
      })
      // The first attempt fails, so the event must arrive twice.
      return new Response('', { status: received.length === 1 ? 503 : 204 })
    },
  })

  // The hooks are children of git http-backend, a child of this process, so
  // this environment is theirs.
  process.env.WALGIT_STORE_DIR = storeDir
  process.env.WALGIT_WEBHOOK_URL = `http://127.0.0.1:${hook.port}/hook`
  process.env.WALGIT_WEBHOOK_SECRET = SECRET

  server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: createHttpHandler({
      reposDir,
      tokens: [TOKEN],
      ensureRepo: ensureBareRepo,
      syncRepo: (repo) => syncRepo(new FileStore(storeDir), repo),
      runBackend: runGitHttpBackend,
      capabilities: capabilitiesFrom(process.env),
    }),
  })
})

afterAll(() => {
  server.stop(true)
  hook.stop(true)
  delete process.env.WALGIT_STORE_DIR
  delete process.env.WALGIT_WEBHOOK_URL
  delete process.env.WALGIT_WEBHOOK_SECRET
  for (const dir of [reposDir, scratch, storeDir]) fs.rmSync(dir, { recursive: true, force: true })
})

async function until<T>(read: () => T | undefined, ms: number): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error('timed out waiting for the webhook')
    await Bun.sleep(50)
  }
}

test('a push delivers a signed POST, retried after a 5xx, that the receiver can verify', async () => {
  const work = path.join(scratch, 'work')
  fs.mkdirSync(work)
  await git(work, 'init', '-q', '.')
  fs.writeFileSync(path.join(work, 'README'), 'webhook\n')
  await git(work, 'add', 'README')
  await git(work, '-c', 'user.email=a@example.test', '-c', 'user.name=a', 'commit', '-qm', 'one')
  const sha = (await git(work, 'rev-parse', 'HEAD')).out.trim()

  const pushed = await git(
    work,
    'push',
    `http://walgit:${TOKEN}@127.0.0.1:${server.port}/hooked.git`,
    'HEAD:refs/heads/main',
  )
  expect(pushed.status).toBe(0)

  const second = await until(() => received[1], 15_000)
  const first = received[0]!
  const payload = JSON.parse(second.body)
  expect(payload).toMatchObject({ repo: 'hooked', ref: 'refs/heads/main', oldSha: null, sha })
  // The same event both times: a receiver de-duplicates on the id.
  expect(first.body).toBe(second.body)
  expect(second.id).toBe(payload.id)

  const verify = (body: string) =>
    verifyWebhook({
      secret: SECRET,
      body,
      signature: second.signature,
      timestamp: second.timestamp,
    })
  expect(await verify(second.body)).toBe(true)
  expect(await verify(second.body.replace(sha, '0'.repeat(40)))).toBe(false)
}, 30_000)

test('a push that moves thousands of refs delivers every event (the payload no longer rides in argv)', async () => {
  // Linux caps one argument at 128 KiB. ~140 bytes a ref puts 1,500 of them
  // past it: the announcer used to be spawned with the whole push as ONE JSON
  // argument, the spawn failed with E2BIG, and nothing at all was announced.
  const REFS = 1_500
  const work = path.join(scratch, 'mirror')
  fs.mkdirSync(work)
  await git(work, 'init', '-q', '.')
  fs.writeFileSync(path.join(work, 'README'), 'mirror\n')
  await git(work, 'add', 'README')
  await git(work, '-c', 'user.email=a@example.test', '-c', 'user.name=a', 'commit', '-qm', 'one')
  const sha = (await git(work, 'rev-parse', 'HEAD')).out.trim()

  const refs = Array.from({ length: REFS }, (_, n) => `create refs/tags/t${n} ${sha}`).join('\n')
  const made = Bun.spawn(['git', 'update-ref', '--stdin'], {
    cwd: work,
    stdin: new TextEncoder().encode(`${refs}\n`),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(await made.exited).toBe(0)

  const before = received.length
  const pushed = await git(
    work,
    'push',
    `http://walgit:${TOKEN}@127.0.0.1:${server.port}/mirrored.git`,
    // Atomic: one ref transaction for all 1,500. Without it receive-pack runs
    // one per ref, a hook process and an Index publish each, which is its own
    // (slow) story and not the one this test is about.
    '--atomic',
    'refs/tags/*:refs/tags/*',
  )
  expect(pushed.status).toBe(0)

  const events = () =>
    received
      .slice(before)
      .map((r) => JSON.parse(r.body) as { ref: string; id: string; push: string; sha: string })
      .filter((e) => e.ref.startsWith('refs/tags/'))
  const all = await until(() => (events().length >= REFS ? events() : undefined), 60_000)
  expect(new Set(all.map((e) => e.ref)).size).toBe(REFS)
  // One push, one id: the events are delivered concurrently and in no order, and
  // this is how a receiver knows they belong together.
  expect(new Set(all.map((e) => e.push)).size).toBe(1)
  expect(all.every((e) => e.sha === sha)).toBe(true)
}, 90_000)

test('a receiver that never answers does not slow the push', async () => {
  // The announcer is detached so nobody waits on it: a receiver that accepts the
  // connection and then says nothing must cost the pusher nothing. Proved by
  // timing a real push to a repository whose webhook points at one, and by the
  // hung receiver having been dialled at all, or this would pass for any reason.
  let hits = 0
  const hang = Bun.serve({
    port: 0,
    fetch: () => {
      hits += 1
      return new Promise<Response>(() => {})
    },
  })
  const saved = process.env.WALGIT_WEBHOOK_URL
  process.env.WALGIT_WEBHOOK_URL = `http://127.0.0.1:${hang.port}/hook`
  try {
    const work = path.join(scratch, 'hung')
    fs.mkdirSync(work)
    await git(work, 'init', '-q', '.')
    fs.writeFileSync(path.join(work, 'README'), 'hung\n')
    await git(work, 'add', 'README')
    await git(work, '-c', 'user.email=a@example.test', '-c', 'user.name=a', 'commit', '-qm', 'one')

    const started = Date.now()
    const pushed = await git(
      work,
      'push',
      `http://walgit:${TOKEN}@127.0.0.1:${server.port}/hung.git`,
      'HEAD:refs/heads/main',
    )
    const took = Date.now() - started
    expect(pushed.status).toBe(0)
    // A per-attempt timeout is five seconds; a push that waited on even one
    // attempt could not have finished this fast.
    expect(took).toBeLessThan(4_000)

    // …and the receiver really was dialled, by the detached announcer.
    await until(() => (hits > 0 ? true : undefined), 15_000)
  } finally {
    if (saved === undefined) delete process.env.WALGIT_WEBHOOK_URL
    else process.env.WALGIT_WEBHOOK_URL = saved
    hang.stop(true)
  }
}, 40_000)

test('a real push whose webhook is refused leaves a line in the log the server forwards', async () => {
  // The announcer is disowned with none of the hook's streams, so what it
  // says used to go nowhere. The server names a file for it and forwards that
  // file to its own log (`src/detached-log.ts`); this is the whole chain, from
  // a real `git push` to the line an operator reads.
  const refuse = Bun.serve({ port: 0, fetch: () => new Response('', { status: 400 }) })
  const file = path.join(scratch, 'detached.log')
  const lines: string[] = []
  const log = forwardDetachedLog(file, { write: (line) => lines.push(line), intervalMs: 50 })
  const saved = process.env.WALGIT_WEBHOOK_URL
  process.env.WALGIT_WEBHOOK_URL = `http://127.0.0.1:${refuse.port}/hook`
  process.env[DETACHED_LOG_ENV] = file
  try {
    const work = path.join(scratch, 'refused')
    fs.mkdirSync(work)
    await git(work, 'init', '-q', '.')
    fs.writeFileSync(path.join(work, 'README'), 'refused\n')
    await git(work, 'add', 'README')
    await git(work, '-c', 'user.email=a@example.test', '-c', 'user.name=a', 'commit', '-qm', 'one')
    const pushed = await git(
      work,
      'push',
      `http://walgit:${TOKEN}@127.0.0.1:${server.port}/refused.git`,
      'HEAD:refs/heads/main',
    )
    // The push is not the webhook's hostage, and says nothing of it.
    expect(pushed.status).toBe(0)
    expect(pushed.out).not.toContain('webhook')

    const line = await until(() => lines.find((entry) => entry.includes('webhook')), 15_000)
    expect(line).toMatch(/^walgit: webhook \S+ refused \(400\); not retried$/)
  } finally {
    if (saved === undefined) delete process.env.WALGIT_WEBHOOK_URL
    else process.env.WALGIT_WEBHOOK_URL = saved
    delete process.env[DETACHED_LOG_ENV]
    log.stop()
    refuse.stop(true)
  }
}, 40_000)
