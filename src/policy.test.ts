/**
 * How a limit is read, and how it is said.
 *
 * Both functions are in `shared/` because the half that enforces a cap and the
 * half that advertises it are different processes, and this is the pair that
 * makes them agree. So the tests are written against the two ways they used to
 * disagree: three copies of `positiveNumber` with two different return types,
 * and two copies of `describeBytes` kept identical by hand.
 */
import { describe, expect, test } from 'bun:test'

import {
  describeBytes,
  EDGE_BODY_LIMIT_BYTES,
  positiveNumber,
  pushCapAdvice,
  RECOMMENDED_MAX_PUSH_BYTES,
  recommendedMaxPushBytes,
} from '../shared/policy'

describe('positiveNumber', () => {
  test('reads a configured limit', () => {
    expect(positiveNumber('100')).toBe(100)
    expect(positiveNumber(' 24 ')).toBe(24)
    expect(positiveNumber('0.5')).toBe(0.5)
  })

  // Every one of these used to be spelled two ways, and a page that printed
  // `NaN MiB` for a typo'd variable is worse than one that claims nothing.
  test('anything that is not a positive number is unset, never zero', () => {
    expect(positiveNumber(undefined)).toBeNull()
    expect(positiveNumber('')).toBeNull()
    expect(positiveNumber('   ')).toBeNull()
    expect(positiveNumber('banana')).toBeNull()
    expect(positiveNumber('0')).toBeNull()
    expect(positiveNumber('-5')).toBeNull()
    expect(positiveNumber('Infinity')).toBeNull()
  })
})

describe('describeBytes', () => {
  test('gives both a unit and the raw count', () => {
    expect(describeBytes(512)).toBe('512 bytes')
    expect(describeBytes(103809024)).toBe('99 MiB (103809024 bytes)')
    expect(describeBytes(2 * 1024 ** 3)).toBe('2 GiB (2147483648 bytes)')
  })
})

describe('pushCapAdvice: the cap a deployment behind the edge body limit should have', () => {
  test('the recommended cap is fine', () => {
    expect(pushCapAdvice(RECOMMENDED_MAX_PUSH_BYTES)).toBeNull()
    expect(pushCapAdvice(10 * 1024 * 1024)).toBeNull()
  })

  test('no cap at all is worth saying, with the number to set', () => {
    const advice = pushCapAdvice(null)
    expect(advice).toContain('WALGIT_MAX_PUSH_BYTES')
    expect(advice).toContain(String(RECOMMENDED_MAX_PUSH_BYTES))
  })

  test('a deployment behind another limit is judged against that one', () => {
    const limit = 500_000_000
    // 200 MiB is over the default limit and well under this one.
    expect(pushCapAdvice(200 * 1024 * 1024)).not.toBeNull()
    expect(pushCapAdvice(200 * 1024 * 1024, limit)).toBeNull()
    expect(pushCapAdvice(limit, limit)).toContain(String(recommendedMaxPushBytes(limit)))
    expect(recommendedMaxPushBytes(limit)).toBe(450_000_000)
    expect(recommendedMaxPushBytes()).toBe(RECOMMENDED_MAX_PUSH_BYTES)
  })

  test('a cap the edge would refuse first is flagged, up to and past the limit', () => {
    expect(pushCapAdvice(EDGE_BODY_LIMIT_BYTES)).not.toBeNull()
    expect(pushCapAdvice(EDGE_BODY_LIMIT_BYTES - 1024)).not.toBeNull()
    // …but one with a MiB of room for the commands is not.
    expect(pushCapAdvice(EDGE_BODY_LIMIT_BYTES - 2 * 1024 * 1024)).toBeNull()
  })
})
