#!/usr/bin/env bun
/**
 * The hosted-git flow, end to end, as a host with tenants would drive it.
 *
 *     bun run e2e:hosted                       # a node it starts itself, file store
 *     bun run e2e:hosted --push-mib 50         # bigger large-push check
 *     bun run e2e:hosted --skip-large          # everything but the large pushes
 *
 *     # against a deployment: it holds the PUBLIC key, you hold the private one
 *     bun run e2e:hosted --origin https://git.example.com \
 *       --admin-token "$WALGIT_ADMIN_TOKEN" --private-key ./issuer-ed25519.pem
 *
 * What it proves, in the order a project meets it:
 *
 *   1. an admin creates a repository (seeded, then a second empty one)
 *   2. the issuer mints a scoped token; a write token clones and pushes a branch
 *   3. a read token clones and cannot push
 *   4. a token for one repository gets nothing from another (git, browse, merge,
 *      admin): the isolation the whole design stands on
 *   5. a compare shows the branch's diff, to a read token, and the branch
 *      downloads as a tar.gz
 *   6. a squash merge lands it as a compare-and-swap; a replay is answered as
 *      the merge it was; a conflict is foretold by the mergeability check,
 *      reported by path, and writes nothing
 *   7. revoking a repository's tokens cuts the old ones and not the new ones
 *   8. usage and delete answer
 *   9. large and concurrent pushes through a write token (`--push-mib`): the
 *      check a loopback test cannot make for pushes that fail only behind a
 *      real edge, runnable against one
 *
 * It is also the reference for the issuer side: `mint()` below is everything
 * a host has to do to sign a token: an Ed25519 signature over a JWT-shaped
 * `header.payload` with claims `{ repo, mode, exp, iat, sub? }`.
 *
 * ## Exit codes
 *
 * | 0  | every check passed |
 * | 1  | at least one check failed |
 * | 64 | the arguments were wrong |
 */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { base64UrlEncode, mintScopedToken } from '../shared/scoped-token'
import { git, gitOk, Run, sleep, TOKEN as LOCAL_ADMIN_TOKEN } from './harness'

// ── arguments ────────────────────────────────────────────────────────────────

interface Options {
  origin: string | null
  adminToken: string
  privateKeyPath: string | null
  pushMib: number
  concurrent: number
  skipLarge: boolean
}

function parseArgs(argv: string[]): Options | string {
  const options: Options = {
    origin: null,
    adminToken: LOCAL_ADMIN_TOKEN,
    privateKeyPath: null,
    pushMib: 20,
    concurrent: 4,
    skipLarge: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]!
    const value = () => argv[++i] ?? ''
    if (flag === '--origin') options.origin = value().replace(/\/+$/, '')
    else if (flag === '--admin-token') options.adminToken = value()
    else if (flag === '--private-key') options.privateKeyPath = value()
    else if (flag === '--push-mib') options.pushMib = Number(value())
    else if (flag === '--concurrent') options.concurrent = Number(value())
    else if (flag === '--skip-large') options.skipLarge = true
    else return `unknown argument ${flag}`
  }
  if (!Number.isFinite(options.pushMib) || options.pushMib < 1) return '--push-mib must be >= 1'
  if (!Number.isInteger(options.concurrent) || options.concurrent < 1) {
    return '--concurrent must be a whole number >= 1'
  }
  if (options.origin && (!options.privateKeyPath || options.adminToken === LOCAL_ADMIN_TOKEN)) {
    return '--origin needs --admin-token and --private-key (the issuer key the deployment trusts)'
  }
  return options
}

const parsed = parseArgs(Bun.argv.slice(2))
if (typeof parsed === 'string') {
  console.error(`walgit hosted: ${parsed}`)
  process.exit(64)
}
const options = parsed

// ── checks ───────────────────────────────────────────────────────────────────

const results: { name: string; ok: boolean; detail: string }[] = []

function check(name: string, ok: boolean, detail = ''): boolean {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
  return ok
}

// ── the issuer ───────────────────────────────────────────────────────────────

/** An Ed25519 private key from a PKCS#8 PEM file. */
async function loadPrivateKey(file: string): Promise<CryptoKey> {
  const pem = fs.readFileSync(file, 'utf8')
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '')
  const der = Uint8Array.from(Buffer.from(body, 'base64'))
  return crypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, false, ['sign'])
}

interface Issuer {
  privateKey: CryptoKey
  /** What the deployment is configured with (`WALGIT_TOKEN_PUBLIC_KEYS`), local runs only. */
  publicKey: string | null
}

async function makeIssuer(): Promise<Issuer> {
  if (options.privateKeyPath) {
    return { privateKey: await loadPrivateKey(options.privateKeyPath), publicKey: null }
  }
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
  return { privateKey: pair.privateKey, publicKey: base64UrlEncode(raw) }
}

// ── http ─────────────────────────────────────────────────────────────────────

let base = ''

interface Reply {
  status: number
  text: string
  json: any
  headers: Headers
}

async function call(
  method: string,
  pathAndQuery: string,
  opts: { token?: string; json?: unknown } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {}
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  if (opts.json !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${base}${pathAndQuery}`, {
    method,
    headers,
    body: opts.json === undefined ? undefined : JSON.stringify(opts.json),
  })
  const text = await res.text()
  let json: unknown = null
  try {
    json = JSON.parse(text)
  } catch {
    /* not JSON */
  }
  return { status: res.status, text, json, headers: res.headers }
}

/** Where git reaches a repository, with the credential as the Basic password. */
function remote(repo: string, credential: string): string {
  const u = new URL(base)
  return `${u.protocol}//walgit:${credential}@${u.host}/${repo}.git`
}

// ── main ─────────────────────────────────────────────────────────────────────

const run = new Run()
let exitCode = 0

try {
  const issuer = await makeIssuer()

  if (options.origin) {
    base = options.origin
  } else {
    const node = await run.node('hosted', {
      WALGIT_HTTP_TOKENS: options.adminToken,
      WALGIT_TOKEN_PUBLIC_KEYS: issuer.publicKey!,
      WALGIT_ADMIN: '1',
      WALGIT_MERGE: '1',
      WALGIT_MERGE_REQUESTED_BY: '1',
      WALGIT_WEB: '1',
    })
    base = `http://127.0.0.1:${node.port}`
  }
  const admin = options.adminToken
  console.log(`walgit hosted: ${base}${options.origin ? '' : ' (local node, file store)'}\n`)

  /** Mint a scoped token the way a host will. Times are seconds since the epoch. */
  const mint = (
    repo: string,
    mode: 'read' | 'write',
    extra: { sub?: string; ttlSeconds?: number; iat?: number } = {},
  ) => {
    const iat = extra.iat ?? Math.floor(Date.now() / 1000)
    return mintScopedToken(issuer.privateKey, {
      repo,
      mode,
      iat,
      exp: iat + (extra.ttlSeconds ?? 600),
      ...(extra.sub ? { sub: extra.sub } : {}),
    })
  }

  const repoA = run.repoId('a')
  const repoB = run.repoId('b')
  const tenant = 'tenant-1'

  // 1. health and the admin gate ------------------------------------------------
  check(
    'health answers without a credential',
    (await call('GET', '/_walgit/health')).status === 200,
  )
  const noAuth = await call('POST', `/_walgit/admin/repos/${repoA}`)
  check('admin create with no credential is refused', noAuth.status === 401, `got ${noAuth.status}`)

  // 2. create ------------------------------------------------------------------
  const created = await call('POST', `/_walgit/admin/repos/${repoA}`, {
    token: admin,
    json: {
      files: { 'README.md': '# project\nline one\nline two\nline three\n', 'src/app.txt': 'app\n' },
      message: 'Initial commit',
      author: { name: 'Host', email: 'host@example.test' },
      branch: 'main',
    },
  })
  check(
    'admin creates a seeded repository',
    created.status === 201 && typeof created.json?.commit === 'string',
    `got ${created.status}`,
  )
  const again = await call('POST', `/_walgit/admin/repos/${repoA}`, { token: admin })
  check('creating the same name twice is a 409', again.status === 409, `got ${again.status}`)
  const createdB = await call('POST', `/_walgit/admin/repos/${repoB}`, { token: admin })
  check('admin creates an empty repository', createdB.status === 201, `got ${createdB.status}`)

  // 3. write token: clone and push a branch --------------------------------------
  const writeA = await mint(repoA, 'write', { sub: tenant })
  const readA = await mint(repoA, 'read', { sub: tenant })
  const work = run.dir('work')
  const clone = path.join(work, 'a')
  const cloned = await git(work, 'clone', '--quiet', remote(repoA, writeA), clone)
  check('a write token clones its repository', cloned.status === 0, cloned.out.trim().slice(0, 120))
  await gitOk(clone, 'config', 'user.email', 'dev@example.test')
  await gitOk(clone, 'config', 'user.name', 'dev')
  await gitOk(clone, 'checkout', '--quiet', '-b', 'feature/one')
  fs.writeFileSync(path.join(clone, 'src/feature.txt'), 'a new file\n')
  fs.writeFileSync(
    path.join(clone, 'README.md'),
    '# project\nline one\nline two CHANGED\nline three\n',
  )
  await gitOk(clone, 'add', '-A')
  await gitOk(clone, 'commit', '--quiet', '-m', 'feature one')
  const pushed = await git(clone, 'push', '--quiet', 'origin', 'feature/one')
  check('a write token pushes a branch', pushed.status === 0, pushed.out.trim().slice(0, 160))

  // 4. read token: clone yes, push no ------------------------------------------
  const readClone = path.join(work, 'a-read')
  const readCloned = await git(work, 'clone', '--quiet', remote(repoA, readA), readClone)
  check('a read token clones', readCloned.status === 0, readCloned.out.trim().slice(0, 120))
  await gitOk(readClone, 'config', 'user.email', 'dev@example.test')
  await gitOk(readClone, 'config', 'user.name', 'dev')
  fs.writeFileSync(path.join(readClone, 'nope.txt'), 'x\n')
  await gitOk(readClone, 'add', '-A')
  await gitOk(readClone, 'commit', '--quiet', '-m', 'should not land')
  const readPush = await git(readClone, 'push', '--quiet', 'origin', 'HEAD:refs/heads/nope')
  check('a read token cannot push', readPush.status !== 0)

  // 5. isolation -----------------------------------------------------------------
  const lsOther = await git(work, 'ls-remote', remote(repoB, writeA))
  check("a token for one repository gets nothing from another's git endpoint", lsOther.status !== 0)
  const browseOther = await call(
    'GET',
    `/_walgit/browse?repo=${repoB}&op=compare&base=main&head=main`,
    {
      token: readA,
    },
  )
  check('…nor its browse/compare', browseOther.status === 403, `got ${browseOther.status}`)
  const mergeOther = await call('POST', `/_walgit/merge?repo=${repoB}`, {
    token: writeA,
    json: { source: 'x', target: 'main', method: 'fast-forward', expected: 'f'.repeat(40) },
  })
  check('…nor its merge', mergeOther.status === 403, `got ${mergeOther.status}`)
  const adminWithScoped = await call('GET', `/_walgit/admin/repos/${repoA}/usage`, {
    token: writeA,
  })
  check(
    'a scoped token is refused on the admin routes',
    adminWithScoped.status === 403,
    `got ${adminWithScoped.status}`,
  )
  const badSig = `${writeA.slice(0, -4)}AAAA`
  const forged = await git(work, 'ls-remote', remote(repoA, badSig))
  check('a token with a bad signature is refused', forged.status !== 0)
  const expired = await mint(repoA, 'read', {
    iat: Math.floor(Date.now() / 1000) - 3600,
    ttlSeconds: 60,
  })
  const expiredLs = await git(work, 'ls-remote', remote(repoA, expired))
  check('an expired token is refused', expiredLs.status !== 0)

  // 6. compare -------------------------------------------------------------------
  const compare = await call(
    'GET',
    `/_walgit/browse?repo=${repoA}&op=compare&base=main&head=feature/one`,
    { token: readA },
  )
  const files: { path: string; status: string }[] = compare.json?.files ?? []
  check(
    'a read token compares a branch with main',
    compare.status === 200 &&
      files.some((f) => f.path === 'src/feature.txt' && f.status === 'added') &&
      files.some((f) => f.path === 'README.md' && f.status === 'modified'),
    `got ${compare.status}, ${files.length} file(s)`,
  )
  check(
    'the compare carries the unified diff',
    typeof compare.json?.diff === 'string' && compare.json.diff.includes('line two CHANGED'),
  )

  const archive = await call('GET', `/_walgit/browse?repo=${repoA}&op=archive&ref=feature/one`, {
    token: readA,
  })
  check(
    'a read token downloads the branch as a tar.gz that names its commit',
    archive.status === 200 &&
      archive.headers.get('content-type') === 'application/gzip' &&
      /^[0-9a-f]{40}$/.test(archive.headers.get('x-walgit-commit') ?? ''),
    `got ${archive.status}`,
  )

  // 7. merge ---------------------------------------------------------------------
  const tipOf = async (ref: string) => {
    const out = await git(work, 'ls-remote', remote(repoA, writeA), ref)
    return out.out.split('\t')[0]?.trim() ?? ''
  }
  const mainBefore = await tipOf('refs/heads/main')
  const squash = (source: string, expected: string, token = writeA) =>
    call('POST', `/_walgit/merge?repo=${repoA}`, {
      token,
      json: {
        source,
        target: 'main',
        method: 'squash',
        expected,
        message: `Land ${source}`,
        author: { name: 'Host', email: 'host@example.test' },
      },
    })
  const readMerge = await squash('feature/one', mainBefore, readA)
  check('a read token cannot merge', readMerge.status === 403, `got ${readMerge.status}`)
  const merged = await squash('feature/one', mainBefore)
  check(
    'a write token squash-merges a branch',
    merged.status === 200,
    `got ${merged.status} ${merged.text.slice(0, 160)}`,
  )
  const mainAfter = await tipOf('refs/heads/main')
  check(
    'main moved to the merge commit',
    mainAfter !== '' && mainAfter !== mainBefore && mainAfter === merged.json?.commit,
  )
  // A caller whose reply was lost asks again with the `expected` it always had:
  // that is the same merge, answered as one, and moves nothing.
  const replay = await squash('feature/one', mainBefore)
  check(
    'replaying a merge that already landed is answered as that merge (already), and writes nothing',
    replay.status === 200 &&
      replay.json?.already === true &&
      replay.json?.commit === mainAfter &&
      (await tipOf('refs/heads/main')) === mainAfter,
    `got ${replay.status} already=${replay.json?.already}`,
  )
  const stale = await squash('feature/one', 'f'.repeat(40))
  check(
    'a merge onto a commit main was never at is a 409 stale, and writes nothing',
    stale.status === 409 &&
      stale.json?.error === 'stale' &&
      (await tipOf('refs/heads/main')) === mainAfter,
    `got ${stale.status} ${stale.json?.error}`,
  )
  const trailerClone = path.join(work, 'trailer-check')
  await gitOk(work, 'clone', '--quiet', remote(repoA, writeA), trailerClone)
  const message = await gitOk(trailerClone, 'log', '-1', '--format=%B', mainAfter)
  check('the squash commit records what was merged', message.includes('Merged-from: '))
  // Who asked is written only where the deployment turned it on
  // (`WALGIT_MERGE_REQUESTED_BY`): this script's own node does, and a
  // deployment's answer is reported, not judged.
  if (options.origin) {
    console.log(
      `      (the deployment ${message.includes('Requested-by: ') ? 'names' : 'does not name'} who asked in the commit)`,
    )
  } else {
    check(
      'and, where the deployment asks for it, who asked',
      message.includes(`Requested-by: ${tenant}`),
      message.trim().split('\n').slice(-2).join(' | '),
    )
  }

  // a conflict: two branches from the same base change the same line
  await gitOk(clone, 'fetch', '--quiet', 'origin')
  for (const [branch, text] of [
    ['c1', 'one'],
    ['c2', 'two'],
  ] as const) {
    await gitOk(clone, 'checkout', '--quiet', '-B', branch, 'origin/main')
    fs.writeFileSync(
      path.join(clone, 'README.md'),
      `# project\nline one\nconflict ${text}\nline three\n`,
    )
    await gitOk(clone, 'commit', '--quiet', '-am', `${branch} edit`)
    await gitOk(clone, 'push', '--quiet', 'origin', branch)
  }
  const m1 = await squash('c1', mainAfter)
  check('the first of two conflicting branches merges', m1.status === 200, `got ${m1.status}`)
  const mainAfterC1 = await tipOf('refs/heads/main')
  const c2Tip = await tipOf('refs/heads/c2')
  const wouldMerge = await call(
    'GET',
    `/_walgit/browse?repo=${repoA}&op=mergeable&base=${mainAfterC1}&head=${c2Tip}`,
    { token: readA },
  )
  check(
    'a read token is told the second would conflict, by path, and nothing moves',
    wouldMerge.status === 200 &&
      wouldMerge.json?.result === 'conflict' &&
      (wouldMerge.json?.paths ?? []).includes('README.md') &&
      (await tipOf('refs/heads/main')) === mainAfterC1,
    `got ${wouldMerge.status} ${wouldMerge.json?.result}`,
  )
  const m2 = await squash('c2', mainAfterC1)
  check(
    'the second is a 409 conflict naming the path, and writes nothing',
    m2.status === 409 &&
      m2.json?.error === 'conflict' &&
      (m2.json?.conflicts ?? []).includes('README.md') &&
      (await tipOf('refs/heads/main')) === mainAfterC1,
    `got ${m2.status} ${m2.json?.error}`,
  )

  // 8. revocation ----------------------------------------------------------------
  const preRevoke = await mint(repoA, 'read', { sub: tenant })
  check(
    'a token works before its repository revokes',
    (await git(work, 'ls-remote', remote(repoA, preRevoke))).status === 0,
  )
  await sleep(1200)
  const revoked = await call('POST', `/_walgit/admin/repos/${repoA}/revoke-tokens`, {
    token: admin,
  })
  check(
    "admin revokes the repository's tokens",
    revoked.status === 200 && typeof revoked.json?.tokensValidSince === 'string',
    `got ${revoked.status}`,
  )
  const afterRevoke = await git(work, 'ls-remote', remote(repoA, preRevoke))
  check('…and the old token is refused', afterRevoke.status !== 0)
  const writeRevoked = await git(work, 'ls-remote', remote(repoA, writeA))
  check('…including the write token issued earlier', writeRevoked.status !== 0)
  await sleep(1200)
  const fresh = await mint(repoA, 'write', { sub: tenant })
  check(
    '…while a token issued after the revocation works',
    (await git(work, 'ls-remote', remote(repoA, fresh))).status === 0,
  )
  const stillOther = await mint(repoB, 'read', { sub: tenant })
  check(
    "…and another repository's tokens are unaffected",
    (await git(work, 'ls-remote', remote(repoB, stillOther))).status === 0,
  )

  // 9. usage ---------------------------------------------------------------------
  const usage = await call('GET', `/_walgit/admin/repos/${repoA}/usage`, { token: admin })
  check(
    'usage answers, and shows the revocation',
    usage.status === 200 && usage.json?.tokensValidSince != null,
    `got ${usage.status}`,
  )

  // 10. large and concurrent pushes ------------------------------------------------
  if (options.skipLarge) {
    console.log('\n(large pushes skipped)')
  } else {
    const bytes = options.pushMib * 1024 * 1024
    const randomFile = (file: string) => {
      const fd = fs.openSync(file, 'w')
      const chunk = new Uint8Array(65536)
      for (let written = 0; written < bytes; written += chunk.length) {
        crypto.getRandomValues(chunk)
        fs.writeSync(fd, chunk)
      }
      fs.closeSync(fd)
    }
    const newRepoWithClone = async (label: string) => {
      const id = run.repoId(label)
      const made = await call('POST', `/_walgit/admin/repos/${id}`, {
        token: admin,
        json: {
          files: { 'README.md': `${label}\n` },
          message: 'seed',
          author: { name: 'Host', email: 'host@example.test' },
        },
      })
      if (made.status !== 201)
        throw new Error(`could not create ${id}: ${made.status} ${made.text}`)
      const token = await mint(id, 'write', { sub: tenant, ttlSeconds: 3600 })
      const dir = path.join(run.dir(label), 'c')
      await gitOk(path.dirname(dir), 'clone', '--quiet', remote(id, token), dir)
      await gitOk(dir, 'config', 'user.email', 'dev@example.test')
      await gitOk(dir, 'config', 'user.name', 'dev')
      return { id, token, dir }
    }
    const pushBlob = async (dir: string, name: string, branch = 'main') => {
      randomFile(path.join(dir, name))
      await gitOk(dir, 'add', name)
      await gitOk(dir, 'commit', '--quiet', '-m', `add ${name}`)
      const started = Date.now()
      const out = await git(dir, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`)
      return { ok: out.status === 0, ms: Date.now() - started, out: out.out.trim().slice(0, 200) }
    }

    console.log(`\nlarge pushes (${options.pushMib} MiB of incompressible data each)`)
    const single = await newRepoWithClone('big')
    const one = await pushBlob(single.dir, 'blob1.bin')
    check(`one ${options.pushMib} MiB push`, one.ok, `${(one.ms / 1000).toFixed(1)} s ${one.out}`)

    const separate = await Promise.all(
      Array.from({ length: options.concurrent }, (_, n) => newRepoWithClone(`par${n}`)),
    )
    const parallel = await Promise.all(separate.map((r, n) => pushBlob(r.dir, `p${n}.bin`)))
    check(
      `${options.concurrent} concurrent pushes to different repositories`,
      parallel.every((r) => r.ok),
      parallel.map((r) => `${(r.ms / 1000).toFixed(1)}s${r.ok ? '' : ' FAILED'}`).join(', '),
    )

    // Several clones of ONE repository, each pushing its own branch at once:
    // the Index compare-and-swap is the contended step.
    const shared = await newRepoWithClone('same')
    const clones = await Promise.all(
      Array.from({ length: options.concurrent }, async (_, n) => {
        const dir = path.join(run.dir(`same${n}`), 'c')
        await gitOk(path.dirname(dir), 'clone', '--quiet', remote(shared.id, shared.token), dir)
        await gitOk(dir, 'config', 'user.email', 'dev@example.test')
        await gitOk(dir, 'config', 'user.name', 'dev')
        return dir
      }),
    )
    const sameRepo = await Promise.all(
      clones.map((dir, n) => pushBlob(dir, `s${n}.bin`, `branch-${n}`)),
    )
    check(
      `${options.concurrent} concurrent pushes of different branches to ONE repository`,
      sameRepo.every((r) => r.ok),
      sameRepo
        .map((r) => `${(r.ms / 1000).toFixed(1)}s${r.ok ? '' : ` FAILED ${r.out}`}`)
        .join(', '),
    )
  }

  // 11. admin hardening ------------------------------------------------------------
  const dotGit = await call('POST', `/_walgit/admin/repos/${run.repoId('dotgit')}.git`, {
    token: admin,
  })
  check('an admin name ending in .git is refused', dotGit.status === 400, `got ${dotGit.status}`)
  const browserish = await fetch(`${base}/_walgit/admin/repos/${run.repoId('csrf')}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${admin}`, origin: 'https://evil.example' },
  })
  check(
    'an admin request carrying an Origin is refused',
    browserish.status === 403,
    `got ${browserish.status}`,
  )
  const formish = await fetch(`${base}/_walgit/admin/repos/${run.repoId('form')}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${admin}`, 'content-type': 'text/plain' },
    body: '{}',
  })
  check(
    'an admin body that is not JSON is refused',
    formish.status === 415,
    `got ${formish.status}`,
  )
  const longLived = await mint(repoA, 'read', { ttlSeconds: 31 * 24 * 3600 })
  check(
    'a token good for more than 30 days is refused',
    (await git(work, 'ls-remote', remote(repoA, longLived))).status !== 0,
  )

  // 12. delete -------------------------------------------------------------------
  const beforeDelete = await mint(repoB, 'read', { sub: tenant })
  const deleted = await call('DELETE', `/_walgit/admin/repos/${repoB}`, { token: admin })
  check(
    'admin deletes a repository',
    deleted.status === 200,
    `got ${deleted.status} ${deleted.json?.status ?? ''}`,
  )
  check(
    '…and its tokens stop working at once',
    (await git(work, 'ls-remote', remote(repoB, beforeDelete))).status !== 0,
  )
} catch (error) {
  console.error(`\nwalgit hosted: ${(error as Error).message}`)
  results.push({ name: 'the run completed', ok: false, detail: (error as Error).message })
} finally {
  await run.cleanup()
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length > 0) {
  console.log('failed:')
  for (const f of failed) console.log(`  - ${f.name}${f.detail ? ` (${f.detail})` : ''}`)
  exitCode = 1
}
process.exit(exitCode)
