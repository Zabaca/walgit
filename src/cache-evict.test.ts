/**
 * Keeping the disk cache from filling the disk (`src/cache-evict.ts`).
 *
 * Real directories under a temp `reposDir`; the only thing stood in for is the
 * free-space reading, because a test cannot fill a disk. The policy under test
 * is which directories go, in what order, and which are never touched.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { USED_MARKER } from '../shared/container-snapshot'
import {
  DEFAULT_MIN_FREE_BYTES,
  DEFAULT_MIN_IDLE_MS,
  ensureCacheRoom,
  freeBytesOf,
  roomOptionsFromEnv,
  touchUsed,
} from './cache-evict'

let reposDir = ''
const NOW = Date.UTC(2026, 10, 12, 12, 0, 0)
const MIN = 60_000

beforeEach(() => {
  reposDir = fs.mkdtempSync(path.join(os.tmpdir(), 'walgit-evict-'))
})
afterEach(() => {
  fs.rmSync(reposDir, { recursive: true, force: true })
})

/** A repository directory last used `agoMs` before NOW, holding a little data. */
function repo(name: string, agoMs: number | null) {
  const dir = path.join(reposDir, name)
  fs.mkdirSync(path.join(dir, 'objects'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'HEAD'), 'ref: refs/heads/main\n')
  if (agoMs !== null) touchUsed(dir, NOW - agoMs)
  // The directory's own mtime is made recent on purpose: git moves it for its own
  // reasons, and the policy must read the marker instead.
  fs.utimesSync(dir, new Date(NOW), new Date(NOW))
  return dir
}

/** Free space that starts at `start` and grows by `perRemoval` each time something is removed. */
function disk(start: number, perRemoval: number) {
  let free = start
  return {
    freeBytes: () => free,
    remove: (dir: string) => {
      fs.rmSync(dir, { recursive: true, force: true })
      free += perRemoval
    },
  }
}

const exists = (name: string) => fs.existsSync(path.join(reposDir, name))

describe('ensureCacheRoom', () => {
  test('does nothing while there is room', () => {
    repo('a.git', 60 * MIN)
    const d = disk(2000, 500)
    const res = ensureCacheRoom({ reposDir, minFreeBytes: 1000, now: () => NOW, ...d })
    expect(res.evicted).toEqual([])
    expect(exists('a.git')).toBe(true)
  })

  test('removes the longest-unused first, and stops as soon as there is room', () => {
    repo('new.git', 30 * MIN)
    repo('oldest.git', 300 * MIN)
    repo('middle.git', 120 * MIN)
    const d = disk(100, 450) // one removal reaches 550; the floor is 500
    const res = ensureCacheRoom({ reposDir, minFreeBytes: 500, now: () => NOW, ...d })
    expect(res.evicted).toEqual(['oldest.git'])
    expect(exists('oldest.git')).toBe(false)
    expect(exists('middle.git')).toBe(true)
    expect(exists('new.git')).toBe(true)
  })

  test('keeps going, oldest first, while there is still not enough', () => {
    repo('a.git', 300 * MIN)
    repo('b.git', 200 * MIN)
    repo('c.git', 100 * MIN)
    const d = disk(0, 100)
    const res = ensureCacheRoom({ reposDir, minFreeBytes: 250, now: () => NOW, ...d })
    expect(res.evicted).toEqual(['a.git', 'b.git', 'c.git'])
    expect(res.freeBytes).toBe(300)
  })

  test('a repository used within the idle time is never removed, even when the disk is full', () => {
    repo('busy.git', 2 * MIN)
    repo('idle.git', 60 * MIN)
    const d = disk(0, 10)
    const res = ensureCacheRoom({
      reposDir,
      minFreeBytes: 1_000_000,
      minIdleMs: DEFAULT_MIN_IDLE_MS,
      now: () => NOW,
      ...d,
    })
    expect(res.evicted).toEqual(['idle.git'])
    expect(exists('busy.git')).toBe(true)
  })

  test('the repository being asked for is never removed, however old', () => {
    repo('wanted.git', 999 * MIN)
    repo('other.git', 500 * MIN)
    const d = disk(0, 10)
    const res = ensureCacheRoom({
      reposDir,
      keep: 'wanted.git',
      minFreeBytes: 1_000_000,
      now: () => NOW,
      ...d,
    })
    expect(res.evicted).toEqual(['other.git'])
    expect(exists('wanted.git')).toBe(true)
  })

  test('only <repo>.git directories are candidates: other files and folders are left alone', () => {
    repo('gone.git', 300 * MIN)
    fs.writeFileSync(path.join(reposDir, 'notes.txt'), 'keep me')
    fs.mkdirSync(path.join(reposDir, 'somebody-elses'))
    fs.writeFileSync(path.join(reposDir, 'file.git'), 'a file named like a repository')
    const d = disk(0, 10)
    const res = ensureCacheRoom({ reposDir, minFreeBytes: 1_000_000, now: () => NOW, ...d })
    expect(res.evicted).toEqual(['gone.git'])
    expect(exists('notes.txt')).toBe(true)
    expect(exists('somebody-elses')).toBe(true)
    expect(exists('file.git')).toBe(true)
  })

  test('where free space cannot be read nothing is removed', () => {
    repo('a.git', 999 * MIN)
    const res = ensureCacheRoom({
      reposDir,
      minFreeBytes: 1_000_000,
      now: () => NOW,
      freeBytes: () => null,
    })
    expect(res).toEqual({ evicted: [], freeBytes: null })
    expect(exists('a.git')).toBe(true)
  })

  test('a repository with no marker is judged by its own mtime', () => {
    const dir = repo('unmarked.git', null)
    fs.rmSync(path.join(dir, USED_MARKER), { force: true })
    fs.utimesSync(dir, new Date(NOW - 90 * MIN), new Date(NOW - 90 * MIN))
    const d = disk(0, 10)
    const res = ensureCacheRoom({ reposDir, minFreeBytes: 5, now: () => NOW, ...d })
    expect(res.evicted).toEqual(['unmarked.git'])
  })

  test('the marker, not the directory, says when a repository was used', () => {
    // `repo()` sets every directory's own mtime to NOW; the marker is the only
    // thing that makes `stale` older than `fresh`.
    repo('fresh.git', 20 * MIN)
    repo('stale.git', 200 * MIN)
    const d = disk(0, 10)
    const res = ensureCacheRoom({ reposDir, minFreeBytes: 5, now: () => NOW, ...d })
    expect(res.evicted).toEqual(['stale.git'])
  })
})

describe('touchUsed', () => {
  test('creates the marker and moves it forward', () => {
    const dir = path.join(reposDir, 'x.git')
    fs.mkdirSync(dir)
    touchUsed(dir, NOW - 5 * MIN)
    expect(fs.statSync(path.join(dir, USED_MARKER)).mtimeMs).toBe(NOW - 5 * MIN)
    touchUsed(dir, NOW)
    expect(fs.statSync(path.join(dir, USED_MARKER)).mtimeMs).toBe(NOW)
  })

  test('never throws, even for a directory that is gone', () => {
    expect(() => touchUsed(path.join(reposDir, 'missing.git'))).not.toThrow()
  })
})

describe('the real disk reading', () => {
  test('freeBytesOf answers a positive number for a real directory', () => {
    const free = freeBytesOf(reposDir)
    expect(free).not.toBeNull()
    expect(free!).toBeGreaterThan(0)
  })
})

describe('roomOptionsFromEnv', () => {
  test('unset means the defaults apply (undefined here, so the caller takes them)', () => {
    expect(roomOptionsFromEnv({})).toEqual({ minFreeBytes: undefined, minIdleMs: undefined })
    expect(DEFAULT_MIN_FREE_BYTES).toBe(1024 ** 3)
  })

  test('a positive number is used; zero, negative and junk are not', () => {
    expect(
      roomOptionsFromEnv({
        WALGIT_CACHE_MIN_FREE_BYTES: '5000',
        WALGIT_CACHE_MIN_IDLE_SECONDS: '30',
      }),
    ).toEqual({ minFreeBytes: 5000, minIdleMs: 30_000 })
    for (const bad of ['0', '-1', 'lots', '']) {
      expect(roomOptionsFromEnv({ WALGIT_CACHE_MIN_FREE_BYTES: bad }).minFreeBytes).toBeUndefined()
    }
  })
})
