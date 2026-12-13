/**
 * The compute gate: how many expensive requests run at once, in total and per
 * source. Pure, no clock, no I/O.
 */

import { describe, expect, test } from 'bun:test'

import {
  archiveLimitsFromEnv,
  compareLimitsFromEnv,
  createComputeGate,
  DEFAULT_ARCHIVE_LIMITS,
  DEFAULT_COMPARE_LIMITS,
} from './compute-gate'

describe('createComputeGate', () => {
  test('refuses past the total, and a release frees a slot', () => {
    const gate = createComputeGate({ total: 2, perSource: 2 })
    const a = gate.enter('a')
    const b = gate.enter('b')
    expect(a).not.toBeNull()
    expect(b).not.toBeNull()
    expect(gate.enter('c')).toBeNull()
    a!()
    expect(gate.enter('c')).not.toBeNull()
  })

  test("refuses past one source's share without touching another's", () => {
    const gate = createComputeGate({ total: 10, perSource: 1 })
    expect(gate.enter('a')).not.toBeNull()
    expect(gate.enter('a')).toBeNull()
    expect(gate.enter('b')).not.toBeNull()
  })

  test('a release called twice frees one slot, not two', () => {
    const gate = createComputeGate({ total: 2, perSource: 2 })
    const a = gate.enter('a')!
    gate.enter('b')
    a()
    a()
    // One slot is free (not two), so exactly one more entry fits.
    expect(gate.enter('c')).not.toBeNull()
    expect(gate.enter('d')).toBeNull()
  })

  test('an unattributable source counts against the total only', () => {
    const gate = createComputeGate({ total: 3, perSource: 1 })
    expect(gate.enter(null)).not.toBeNull()
    expect(gate.enter(null)).not.toBeNull()
    expect(gate.enter(null)).not.toBeNull()
    expect(gate.enter(null)).toBeNull()
  })

  test('a source can come back after releasing its share', () => {
    const gate = createComputeGate({ total: 5, perSource: 1 })
    const first = gate.enter('a')!
    expect(gate.enter('a')).toBeNull()
    first()
    expect(gate.enter('a')).not.toBeNull()
  })
})

describe('compareLimitsFromEnv', () => {
  test('unset means six in all and two for one source, which leaves a third source room', () => {
    expect(compareLimitsFromEnv({})).toEqual(DEFAULT_COMPARE_LIMITS)
    expect(DEFAULT_COMPARE_LIMITS).toEqual({ total: 6, perSource: 2 })
    // Two sources at their full share do not hold every slot.
    expect(DEFAULT_COMPARE_LIMITS.total).toBeGreaterThan(2 * DEFAULT_COMPARE_LIMITS.perSource)
  })

  test('a whole positive number is used', () => {
    expect(
      compareLimitsFromEnv({
        WALGIT_MAX_CONCURRENT_COMPARES: '12',
        WALGIT_MAX_CONCURRENT_COMPARES_PER_SOURCE: '3',
      }),
    ).toEqual({ total: 12, perSource: 3 })
  })

  test('zero, negative, fractional and junk fall back to the default, never to "refuse everything"', () => {
    for (const bad of ['0', '-1', '1.5', 'many', '']) {
      expect(
        compareLimitsFromEnv({
          WALGIT_MAX_CONCURRENT_COMPARES: bad,
          WALGIT_MAX_CONCURRENT_COMPARES_PER_SOURCE: bad,
        }),
      ).toEqual(DEFAULT_COMPARE_LIMITS)
    }
  })
})

describe('archiveLimitsFromEnv', () => {
  test('unset means three in all and one for one source, which leaves a third source room', () => {
    expect(archiveLimitsFromEnv({})).toEqual(DEFAULT_ARCHIVE_LIMITS)
    expect(DEFAULT_ARCHIVE_LIMITS).toEqual({ total: 3, perSource: 1 })
    expect(DEFAULT_ARCHIVE_LIMITS.total).toBeGreaterThan(2 * DEFAULT_ARCHIVE_LIMITS.perSource)
  })

  test('a whole positive number is used, and junk falls back to the default', () => {
    expect(
      archiveLimitsFromEnv({
        WALGIT_MAX_CONCURRENT_ARCHIVES: '6',
        WALGIT_MAX_CONCURRENT_ARCHIVES_PER_SOURCE: '2',
      }),
    ).toEqual({ total: 6, perSource: 2 })
    for (const bad of ['0', '-1', '1.5', 'many', '']) {
      expect(
        archiveLimitsFromEnv({
          WALGIT_MAX_CONCURRENT_ARCHIVES: bad,
          WALGIT_MAX_CONCURRENT_ARCHIVES_PER_SOURCE: bad,
        }),
      ).toEqual(DEFAULT_ARCHIVE_LIMITS)
    }
  })
})
