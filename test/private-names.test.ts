import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

/**
 * This repository is public and walgit grew up beside private projects: no
 * tracked file names one, its people or its hosts, or holds a tailnet address.
 * Say what the sentence needs instead ("one consumer's own module"), invent the
 * names in a test, and use 192.0.2.0/24 for an example address.
 *
 * The names are not listed here, only the first 16 hex characters of each one's
 * sha256. To add one, write it in lower case with nothing between its words
 * ("Some Project" is `someproject`):
 *
 *   printf %s someproject | shasum -a 256 | cut -c1-16
 *
 * It judges this repository only. In a project that keeps a copy of walgit in a
 * folder of its own, the whole-tree test skips itself.
 *
 * What this cannot do:
 * - hide a name from someone who guesses it: they can hash the guess;
 * - know a name nobody has added;
 * - see a name inside a longer word (`someprojects`), or one of more than three
 *   words, or one broken over two lines;
 * - read base64: a long unbroken run with capitals, small letters and digits
 *   spells short names by chance, so it is skipped.
 */
const PRIVATE = `
  01484d723634157f 037c07b23a199016 0765b48639052909 123d82871543240e 2bf63c7a156e0e84
  2ca3b666d1bc851a 35d55c9b4d2477b3 3b6eacba866af413 3e925d8547e1171c 403d2d442d47b002
  47fceb86fa0afc25 567bca67a9db5908 5eca53c0117f1e84 66d6790a07c314bb 6dab2a4458e56d7a
  6e710cdc738882d3 7256aa46d2ba6e6a 74187746c565441f 7d9a4bdcf82d365f 8a4e27f17242552a
  8c4fdf0ede48cb13 95d1932ebab1e5f3 96834dfac8fcec9a 988bd3e8acf41cc8 9a6de47c70541d08
  9baf49839728805d 9d7ab7eb4fa42d59 a36845840e05669c a49aea3ed7d6f13c b84dd41affb8c9d6
  bfaa65a1b7a6da9b d942991b53e6c046 de940cd708cd7789 e4a8fecfef7aba47 e6be0588fd484bfa
  ec020cb57510f509 ee6de848d5dfd827 fb2491a71b28ce86 439a05647ca2e998 d12be551e767a061
  4acee66888423a04 7f93529cc8438b0c f355090ec01bdbd0 2fb9c24c882b8491 c5f1d1bbcd167fdc
`

/**
 * Names that are also everyday words: these count only written as ours, as a
 * path or `owner/name`, or as a possessive in a comment or before \`code\`.
 */
const ORDINARY = `
  31d123108dba5fd3 119c9ae6f9ca741b dfb316701857783d 0f6360072cf8ed9f 13bbbbfaaf34c58e
  45989895066fdbdc b0d50692c066f5d4
`

const ROOT = path.join(import.meta.dir, '..')

/** Whether this folder is the top of its own git repository, not a copy inside another. */
function ownRepository(): boolean {
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: ROOT })
  return top.status === 0 && fs.realpathSync(top.stdout.toString().trim()) === fs.realpathSync(ROOT)
}

const hashes = new Map<string, string>()

function hash(word: string): string {
  let found = hashes.get(word)
  if (found === undefined) {
    found = createHash('sha256').update(word).digest('hex').slice(0, 16)
    hashes.set(word, found)
  }
  return found
}

const OPAQUE = /[A-Za-z0-9+/=]{40,}/g

const isOpaque = (run: string) => /[A-Z]/.test(run) && /[a-z]/.test(run) && /[0-9]/.test(run)

interface Listed {
  names: Set<string>
  ordinary: Set<string>
}

const PATH_FORM = /(?<=(?:zabaca\/|~\/|\b(?:projects|repos|packages|users|home)\/))[a-z0-9-]+/gi
const POSSESSIVE = /([a-z0-9-]+)['’]s\b/gi
const IN_COMMENT = /^\s*(?:\*|#)|\/\/|\/\*|<!--|\s#\s/

/** An ordinary word of the list, written so that it means ours. */
function ordinaryNames(line: string, ordinary: Set<string>, prose: boolean): string[] {
  const written = [...line.matchAll(PATH_FORM)].map((match) => match[0])
  for (const match of line.matchAll(POSSESSIVE)) {
    const beforeCode = /^\s*`/.test(line.slice(match.index + match[0].length))
    if (beforeCode || (!prose && IN_COMMENT.test(line.slice(0, match.index)))) {
      written.push(match[1]!)
    }
  }
  return written
    .map((word) => word.toLowerCase().replaceAll('-', ''))
    .filter((word) => ordinary.has(hash(word)))
}

/**
 * Where `text` holds a listed name: every word, and every two or three in a
 * row run together, `camelCase` counting as two words.
 */
function findNames(
  text: string,
  { names, ordinary }: Listed,
  prose = false,
): { line: number; name: string }[] {
  const found: { line: number; name: string }[] = []
  text.split('\n').forEach((raw, index) => {
    const line = raw.replace(OPAQUE, (run) => (isOpaque(run) ? ' ' : run))
    const words: string[] =
      line
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .match(/[a-z0-9]+/g) ?? []
    // As written too, so a name with a capital inside it is one word as well.
    words.push(...(line.toLowerCase().match(/[a-z0-9]+/g) ?? []))
    const runs = words.flatMap((word, i) => [
      word,
      word + (words[i + 1] ?? ''),
      word + (words[i + 1] ?? '') + (words[i + 2] ?? ''),
    ])
    const hits = [
      ...runs.filter((run) => names.has(hash(run))),
      ...ordinaryNames(line, ordinary, prose),
    ]
    for (const name of new Set(hits)) found.push({ line: index + 1, name })
  })
  return found
}

/** A tailnet's addresses (100.64.0.0/10), which are somebody's machines. */
const TAILNET = /(?<![\d.])100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2}(?![\d.])/g

/** The range's own name, and the resolver every tailnet has. */
const PUBLIC_ADDRESSES = new Set(['100.64.0.0', '100.100.100.100'])

/** The lines of `text` that hold somebody's tailnet address. */
const tailnetLines = (text: string): number[] =>
  text
    .split('\n')
    .flatMap((line, index) =>
      [...line.matchAll(TAILNET)].some(([address]) => !PUBLIC_ADDRESSES.has(address))
        ? [index + 1]
        : [],
    )

/** An address put together here, so that this file holds none. */
const address = (...parts: number[]) => parts.join('.')

describe('no private name is published', () => {
  const listed = (names: string[], ordinary: string[] = []): Listed => ({
    names: new Set(names.map(hash)),
    ordinary: new Set(ordinary.map(hash)),
  })

  test('a listed name is found however it is written, and not inside a longer word', () => {
    const names = listed(['zephyrwidget'])
    for (const written of [
      'zephyrwidget',
      "Zephyr Widget's own module",
      'zephyr-widget',
      'ZephyrWidget',
      'ZEPHYR_WIDGET_TOKEN',
      'https://zephyr.widget/x',
      'const zephyrWidgetRoot = 1',
    ]) {
      expect(findNames(written, names).length).toBeGreaterThan(0)
    }
    expect(findNames('zephyrwidgets, a zephyr and a widget', names)).toEqual([])
    expect(findNames('wZephyrWidget/' + 'aB3'.repeat(20), names)).toEqual([])
    expect(findNames('/home/someone/projects/zephyrwidget/packages/infra', names)).not.toEqual([])
  })

  test('an ordinary word counts only written as ours', () => {
    const names = listed([], ['zephyr'])
    for (const written of [
      'Zabaca/zephyr',
      'git clone ~/zephyr',
      '/Users/zephyr/notes',
      "// zephyr's own copy of it",
      "# the key is on zephyr's machine",
      "zephyr's `d1` module",
    ]) {
      expect(findNames(written, names).length).toBeGreaterThan(0)
    }
    for (const written of ['a zephyr blew', 'const zephyr = 1', 'the Zephyr account']) {
      expect(findNames(written, names)).toEqual([])
    }
    expect(findNames("a note on the zephyr's direction", names, true)).toEqual([])
  })

  test('a tailnet address counts, and the name of the range does not', () => {
    expect(tailnetLines(`host = 'http://${address(100, 67, 1, 2)}:8794'`)).toEqual([1])
    expect(tailnetLines(`ok\n${address(100, 127, 255, 254)}`)).toEqual([2])
    for (const other of [
      `${address(100, 64, 0, 0)}/10`,
      address(100, 100, 100, 100),
      address(100, 128, 0, 1),
      address(192, 0, 2, 10),
      address(1100, 67, 1, 2),
    ]) {
      expect(tailnetLines(other)).toEqual([])
    }
  })

  test.skipIf(!ownRepository())('no tracked file holds one, in its text or its path', () => {
    const names: Listed = {
      names: new Set(PRIVATE.split(/\s+/).filter(Boolean)),
      ordinary: new Set(ORDINARY.split(/\s+/).filter(Boolean)),
    }
    const listedFiles = spawnSync('git', ['ls-files', '-z'], {
      cwd: ROOT,
      maxBuffer: 64 * 1024 * 1024,
    })
    const files = listedFiles.stdout.toString().split('\0').filter(Boolean)
    // A list or a tree with nothing in it would pass by matching nothing.
    expect(names.names.size).toBeGreaterThan(30)
    expect(files.length).toBeGreaterThan(100)

    // File and line only: printing the word would tell a public log which one is private.
    const found = files.flatMap((file) => {
      const full = path.join(ROOT, file)
      // A link's target is listed under its own path, and a folder or a deleted file holds no text.
      const read = fs.statSync(full, { throwIfNoEntry: false })?.isFile()
        ? fs.readFileSync(full, 'utf8')
        : ''
      const text = `${file}\n${read.includes('\0') ? '' : read}`
      const hits = findNames(text, names, file.endsWith('.md')).map((hit) => hit.line)
      return [...new Set([...hits, ...tailnetLines(text)])].map((line) => `${file}:${line - 1}`)
    })

    expect(found).toEqual([])
  }, 60_000)
})
