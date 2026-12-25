/**
 * `WALGIT_ADMITTED_KEYS`: the keys a server that asks for a credential lets in
 * (docs/adr/0032). `SHA256:…` fingerprints, separated by commas or whitespace.
 *
 * Here because two things read it and must agree: what the documents say
 * (`shared/capabilities.ts`) and who the server lets in (`src/http.ts`).
 */

import { isFingerprint } from './provenance'

export type AdmittedKeys = {
  keys: ReadonlySet<string>
  /** Entries that are no fingerprint. Each lets nobody in. */
  invalid: string[]
}

export function parseAdmittedKeys(raw: string | undefined): AdmittedKeys {
  const keys = new Set<string>()
  const invalid: string[] = []
  for (const entry of (raw ?? '').split(/[\s,]+/)) {
    if (entry === '') continue
    if (isFingerprint(entry)) keys.add(entry)
    else invalid.push(entry)
  }
  return { keys, invalid }
}
