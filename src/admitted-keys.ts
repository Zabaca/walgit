/**
 * What the server says at start about `WALGIT_ADMITTED_KEYS` (docs/adr/0032).
 *
 * None of it stops the server. A key is let in only where everything its read
 * rests on is there, and tokens go on either way.
 */

import { parseAdmittedKeys } from '../shared/admitted-keys'
import { flagEnabled, seedValue } from '../shared/policy'

type Env = Record<string, string | undefined>

/** The server asks for a credential and was given keys to admit. */
export function admittedKeysAsked(env: Env): boolean {
  return !flagEnabled(env.WALGIT_PUBLIC) && seedValue(env.WALGIT_ADMITTED_KEYS) !== null
}

/** One line for each thing that keeps a key out; none where the setting is unused. */
export function admittedKeysProblems(env: Env, hasStore: boolean): string[] {
  if (!admittedKeysAsked(env)) return []
  const { keys, invalid } = parseAdmittedKeys(env.WALGIT_ADMITTED_KEYS)
  // Only the start of an entry is printed: what was pasted by mistake may be a secret.
  const problems = invalid.map(
    (entry) =>
      `walgit: a WALGIT_ADMITTED_KEYS entry starting ${JSON.stringify(entry.slice(0, 12))} is not a ` +
      'SHA256: fingerprint, so it lets nobody in',
  )
  const missing = [
    flagEnabled(env.WALGIT_SIGNER_LISTS) ? null : 'WALGIT_SIGNER_LISTS',
    seedValue(env.WALGIT_PUSH_CERT_SEED) === null ? 'WALGIT_PUSH_CERT_SEED' : null,
    seedValue(env.WALGIT_PRIVATE_REPOS) === null ? 'WALGIT_PRIVATE_REPOS' : null,
    hasStore ? null : 'the object store',
    keys.size > 0 ? null : 'a fingerprint in WALGIT_ADMITTED_KEYS',
  ].filter((name) => name !== null)
  if (missing.length > 0) {
    problems.push(
      `walgit: WALGIT_ADMITTED_KEYS is set, but nobody is let in by a key; missing: ${missing.join(', ')}`,
    )
  }
  return problems
}
