/**
 * The one derivation of what this deployment advertises
 * (`shared/capabilities.ts`).
 *
 * It lives in `shared/` because both halves read it and neither may own it, and
 * it is tested here with the rest of the suite rather than behind a Workers
 * runtime — the same arrangement as `landing.test.ts` and `llms.test.ts`.
 *
 * What is asserted is the shape of each predicate rather than any document's
 * wording: three documents and the push path now agree because they read this,
 * so this is the only place the reading itself is checked.
 */

import { describe, expect, test } from 'bun:test'

import {
  capabilitiesFrom,
  DEFAULT_RATE_WINDOW_SECONDS,
  type Capabilities,
  type CapabilityEnv,
} from '../shared/capabilities'
import { announceConfigFromEnv } from './announce'

/**
 * Every fixture goes through here rather than straight into
 * `capabilitiesFrom`, whose parameter is deliberately wide enough to take
 * `process.env`. Annotated `CapabilityEnv`, a misspelled variable in a literal
 * is a compile error; handed to `capabilitiesFrom` directly it would be
 * accepted, read as unset, and leave a `not.toContain` assertion passing
 * against a document that says nothing.
 */
const caps = (env: CapabilityEnv) => capabilitiesFrom(env)

describe('the stream takes both halves', () => {
  /**
   * The behaviour this module changed, and the reason it is a behaviour change
   * rather than a refactor.
   *
   * The Worker used to claim the socket path on `WALGIT_EVENTS_TOKEN` alone
   * while the container's `post-receive` announced only with both. Token-only
   * meant the edge advertised the stream in two documents, answered the
   * handshake with current refs, and then delivered nothing forever — because
   * the push path had no URL to announce to. An advertised socket that never
   * speaks is worse than none, since an agent writes the client before finding
   * out.
   */
  test('is off with either half missing', () => {
    expect(caps({}).events).toBe(false)
    expect(caps({ WALGIT_EVENTS_TOKEN: 'secret' }).events).toBe(false)
    expect(caps({ WALGIT_EVENTS_URL: 'https://agentgit.example' }).events).toBe(false)
  })

  // Blank collapses to unset, the same reading `containerEnv` makes at the seam:
  // a variable cleared to an empty string is a capability turned off, not one
  // configured with nothing.
  test('is off with either half blank', () => {
    for (const [url, token] of [
      ['', 'secret'],
      ['   ', 'secret'],
      ['https://agentgit.example', ''],
      ['https://agentgit.example', '   '],
    ]) {
      expect(caps({ WALGIT_EVENTS_URL: url, WALGIT_EVENTS_TOKEN: token }).events).toBe(false)
    }
  })

  test('is on only with both set', () => {
    expect(
      caps({
        WALGIT_EVENTS_URL: 'https://agentgit.example',
        WALGIT_EVENTS_TOKEN: 'secret',
      }).events,
    ).toBe(true)
  })

  /**
   * The one thing that could still make an advertisement a lie: the push path
   * decides where to announce from `announceConfigFromEnv` (`src/announce.ts`),
   * which reads the same two variables for itself. It is not simply `events` —
   * it returns a `{url, token}` rather than a boolean — so what has to hold is
   * that its truthiness and this flag cannot disagree.
   */
  test('and agrees with what the push path announces to, in every combination', () => {
    for (const url of [undefined, '', '  ', 'https://agentgit.example']) {
      for (const token of [undefined, '', '  ', 'secret']) {
        const env: CapabilityEnv = { WALGIT_EVENTS_URL: url, WALGIT_EVENTS_TOKEN: token }
        expect(caps(env).events).toBe(announceConfigFromEnv(env) !== null)
      }
    }
  })
})

/**
 * The two strengths of the Signer List flag, which used to be a paragraph
 * repeated in three doc comments and enforced nowhere.
 */
describe('the two strengths of the gate', () => {
  const SEED = { WALGIT_PUSH_CERT_SEED: 'nonce-seed' }
  const GATE = { WALGIT_SIGNER_LISTS: '1' }

  /**
   * `pre-receive` refuses on the flag by itself (`signerListsEnabled`,
   * `src/signers.ts`), so a deployment that sets it with no nonce seed refuses
   * EVERY push to a claimed name. Any sentence that only states what is refused
   * has to be corrected there — "world-writable" is more wrong on that
   * deployment, not less.
   */
  test('namesCanRefuse is the flag alone, with no seed', () => {
    const gated = caps(GATE)
    expect(gated.namesCanRefuse).toBe(true)
    expect(gated.signedPushes).toBe(false)
  })

  /**
   * And any sentence that sends somebody off to CLAIM a name needs the seed as
   * well: with the flag and no seed nothing can sign, so they would claim it
   * with an unsigned push and then be refused on every push to it, their own
   * included, with no way to sign out of it.
   */
  test('namesCanBeClaimed needs the seed too', () => {
    expect(caps(GATE).namesCanBeClaimed).toBe(false)
    expect(caps({ ...GATE, ...SEED }).namesCanBeClaimed).toBe(true)
  })

  // The seed without the flag is signing without ownership, which is the state
  // every deployment that took ADR-0011 and not ADR-0012 is in.
  test('and the seed alone claims neither', () => {
    const signing = caps(SEED)
    expect(signing.signedPushes).toBe(true)
    expect(signing.namesCanRefuse).toBe(false)
    expect(signing.namesCanBeClaimed).toBe(false)
  })

  /**
   * Private is ownership spent (docs/adr/0026): there is nobody to be private
   * from until a name has an owner, and a Reader List on a name anyone can
   * write to protects nothing. So the third strength is its own seed AND
   * everything claiming a name needs.
   */
  test('namesCanBePrivate needs its own seed and a claimable name', () => {
    const PRIVATE = { WALGIT_PRIVATE_REPOS: 'read-seed' }
    const OPEN = { WALGIT_PUBLIC: '1' }
    expect(caps({ ...OPEN, ...GATE, ...SEED }).namesCanBePrivate).toBe(false)
    expect(caps({ ...OPEN, ...GATE, ...PRIVATE }).namesCanBePrivate).toBe(false)
    expect(caps({ ...OPEN, ...SEED, ...PRIVATE }).namesCanBePrivate).toBe(false)
    expect(caps({ ...OPEN, ...GATE, ...SEED, ...PRIVATE }).namesCanBePrivate).toBe(true)
  })

  /**
   * And a deployment whose front door already takes a token, because the two
   * credentials cannot both occupy the one `authorization` header.
   *
   * A Read Challenge is Basic auth — fingerprint as the user, signature as the
   * password — and a credentialed deployment answers the token gate FIRST
   * (`src/http.ts`), against the same header. A reader presenting a signature
   * is refused as an unknown token before the read gate is consulted, and a
   * reader presenting the token proves no key: a Private repository there is
   * unreadable by everyone, its owner included. Every document renders Private
   * from this field, so the field is where that has to be false.
   */
  test('and a front door a reader can present a signature to', () => {
    const CLOSED = { WALGIT_SIGNER_LISTS: '1', ...SEED, WALGIT_PRIVATE_REPOS: 'read-seed' }
    expect(caps(CLOSED).namesCanBePrivate).toBe(false)
    expect(caps({ ...CLOSED, WALGIT_PUBLIC: '1' }).namesCanBePrivate).toBe(true)
    // Unchanged by it: ownership is a PUSH gate, and a push carries its
    // certificate in the pack rather than in the header a token arrives in.
    expect(caps(CLOSED).namesCanBeClaimed).toBe(true)
  })
})

/**
 * Proposals (docs/adr/0018): a claimed name takes a signed push to
 * `refs/walgit/proposals/…` from whoever may READ it.
 *
 * Read at the claiming strength and not from the flag alone, because a Proposal
 * is a signed push to a name that HOLDS a Signer List: with no seed nothing can
 * sign, and on a name nobody has claimed the gate refuses nothing, so there is
 * no widening to advertise. A deployment setting the flag by itself would have
 * every document describing a handoff no push could make.
 */
describe('proposals', () => {
  const GATE = { WALGIT_SIGNER_LISTS: '1' }
  const SEED = { WALGIT_PUSH_CERT_SEED: 'a-long-random-seed' }
  const PROPOSALS = { WALGIT_PROPOSALS: '1' }

  test('is the flag and a claimable name', () => {
    expect(caps({ ...GATE, ...SEED }).proposals).toBe(false)
    expect(caps(PROPOSALS).proposals).toBe(false)
    expect(caps({ ...GATE, ...PROPOSALS }).proposals).toBe(false)
    expect(caps({ ...SEED, ...PROPOSALS }).proposals).toBe(false)
    expect(caps({ ...GATE, ...SEED, ...PROPOSALS }).proposals).toBe(true)
  })

  // A credentialed deployment is unchanged by it, unlike Private: a Proposal is
  // a push, and a push carries its certificate in the pack rather than in the
  // one `authorization` header a deployment token occupies.
  test('is unchanged by the front door taking a token', () => {
    expect(caps({ ...GATE, ...SEED, ...PROPOSALS, WALGIT_PUBLIC: '1' }).proposals).toBe(true)
  })
})

/**
 * The boolean-ish variables, which BOTH halves have to read identically: the
 * container enforces append-only from this answer and the edge documents
 * describe it from the same one (`flagEnabled`, docs/adr/0010).
 */
describe('the flags take 1 and true, and nothing else', () => {
  test('publicAccess and appendOnly are on for either spelling', () => {
    for (const raw of ['1', 'true']) {
      expect(caps({ WALGIT_PUBLIC: raw }).publicAccess).toBe(true)
      expect(caps({ WALGIT_APPEND_ONLY: raw }).appendOnly).toBe(true)
    }
  })

  test('and off for everything else', () => {
    for (const raw of [undefined, '', '0', 'yes', 'TRUE', 'on']) {
      expect(caps({ WALGIT_PUBLIC: raw }).publicAccess).toBe(false)
      expect(caps({ WALGIT_APPEND_ONLY: raw }).appendOnly).toBe(false)
    }
  })

  /**
   * The web view is a plain flag and nothing else — no seed, no second
   * variable. It reaches the container's forward list like every capability
   * here, which is what makes the deploy that first sets it replace the running
   * container once (`fingerprintEnv`); nothing inside the container branches on
   * it, because the list is answered at the edge.
   */
  test('the web view is on for either spelling of its flag, and off otherwise', () => {
    for (const raw of ['1', 'true']) expect(caps({ WALGIT_WEB: raw }).web).toBe(true)
    for (const raw of [undefined, '', '0', 'yes', 'TRUE', 'on']) {
      expect(caps({ WALGIT_WEB: raw }).web).toBe(false)
    }
  })
})

/**
 * The three numbers, whose absent value is `null` rather than an omitted key —
 * a document asks `!== null` and gets one answer, and the push path takes the
 * same field as its cap (`limitsOf`, `src/limits.ts`).
 */
describe('a number that is not a positive number is no limit at all', () => {
  const NUMBERS = [
    'WALGIT_RETENTION_HOURS',
    'WALGIT_MAX_PUSH_BYTES',
    'WALGIT_MAX_REPO_BYTES',
    'WALGIT_MAX_NEW_REPOS_PER_SOURCE',
    'WALGIT_MAX_PUSHES_PER_SOURCE',
    'WALGIT_MAX_PUSH_BYTES_PER_SOURCE',
  ] as const
  const READ = {
    WALGIT_RETENTION_HOURS: (c: Capabilities) => c.retentionHours,
    WALGIT_MAX_PUSH_BYTES: (c: Capabilities) => c.maxPushBytes,
    WALGIT_MAX_REPO_BYTES: (c: Capabilities) => c.maxRepoBytes,
    WALGIT_MAX_NEW_REPOS_PER_SOURCE: (c: Capabilities) => c.maxNewReposPerSource,
    WALGIT_MAX_PUSHES_PER_SOURCE: (c: Capabilities) => c.maxPushesPerSource,
    WALGIT_MAX_PUSH_BYTES_PER_SOURCE: (c: Capabilities) => c.maxPushBytesPerSource,
  }

  // Zero would refuse every push and a negative one is a typo; neither may
  // silently become "this host accepts nothing", and neither may reach a
  // document as a stated cap of NaN.
  test('unset, blank, unparseable, zero and negative all read as null', () => {
    for (const name of NUMBERS) {
      for (const raw of [undefined, '', '   ', 'lots', 'NaN', '0', '-1']) {
        expect(READ[name](caps({ [name]: raw }))).toBeNull()
      }
    }
  })

  test('a positive number is the limit', () => {
    expect(caps({ WALGIT_RETENTION_HOURS: '24' }).retentionHours).toBe(24)
    expect(caps({ WALGIT_MAX_PUSH_BYTES: '104857600' }).maxPushBytes).toBe(104857600)
    expect(caps({ WALGIT_MAX_REPO_BYTES: '250000000' }).maxRepoBytes).toBe(250000000)
  })
})

/**
 * The empty environment, which is what a deployment that has configured nothing
 * offers — and what `src/http.ts` falls back to when it is wired without
 * capabilities. Nothing is `undefined`: every field is present and says no.
 */
test('an unconfigured deployment advertises nothing, and says so in every field', () => {
  expect(caps({})).toEqual({
    publicAccess: false,
    appendOnly: false,
    events: false,
    webhook: false,
    signedPushes: false,
    namesCanRefuse: false,
    namesCanBeClaimed: false,
    namesCanBePrivate: false,
    admittedKeys: false,
    proposals: false,
    web: false,
    scopedTokens: false,
    merge: false,
    admin: false,
    retentionHours: null,
    claimedRetentionHours: null,
    maxPushBytes: null,
    maxRepoBytes: null,
    // The per-source window is the one number here that is never null: it is
    // not a limit, it is the unit the three below it are counted in, so an
    // unconfigured deployment still has a window — it simply bounds nothing in
    // it (`src/rate-limit.ts`).
    sourceLimited: false,
    rateWindowSeconds: DEFAULT_RATE_WINDOW_SECONDS,
    maxNewReposPerSource: null,
    maxPushesPerSource: null,
    maxPushBytesPerSource: null,
  })
})

/**
 * A claim buys a longer window only where a claim exists and a window does, and
 * only when it is actually longer — anything else would be a sentence about a
 * name nobody can claim, or a claim that shortened a name's life.
 */
describe('the claimed window', () => {
  const CLAIMABLE: CapabilityEnv = {
    WALGIT_SIGNER_LISTS: '1',
    WALGIT_PUSH_CERT_SEED: 'seed',
    WALGIT_RETENTION_HOURS: '24',
  }

  test('is the configured hours where names can be claimed and expiry is on', () => {
    expect(
      caps({ ...CLAIMABLE, WALGIT_CLAIMED_RETENTION_HOURS: '168' }).claimedRetentionHours,
    ).toBe(168)
  })

  test('is null without a claimed window', () => {
    expect(caps(CLAIMABLE).claimedRetentionHours).toBeNull()
  })

  test('is null where names cannot be claimed', () => {
    const env = { ...CLAIMABLE, WALGIT_CLAIMED_RETENTION_HOURS: '168' }
    expect(caps({ ...env, WALGIT_SIGNER_LISTS: '' }).claimedRetentionHours).toBeNull()
    expect(caps({ ...env, WALGIT_PUSH_CERT_SEED: '' }).claimedRetentionHours).toBeNull()
  })

  test('is null where nothing is collected', () => {
    expect(
      caps({ ...CLAIMABLE, WALGIT_RETENTION_HOURS: '', WALGIT_CLAIMED_RETENTION_HOURS: '168' })
        .claimedRetentionHours,
    ).toBeNull()
  })

  test('is null when it is not longer than the base window', () => {
    for (const hours of ['24', '12']) {
      expect(
        caps({ ...CLAIMABLE, WALGIT_CLAIMED_RETENTION_HOURS: hours }).claimedRetentionHours,
      ).toBeNull()
    }
  })
})

describe('the admin routes flag', () => {
  // The admin credential used to be a token that reads and pushes. These routes
  // make it one that can delete a repository, so they are opt-in: a deployment
  // that upgrades without asking must not gain them.
  test('off unless WALGIT_ADMIN is 1 or true', () => {
    expect(caps({}).admin).toBe(false)
    expect(caps({ WALGIT_ADMIN: '' }).admin).toBe(false)
    expect(caps({ WALGIT_ADMIN: 'yes' }).admin).toBe(false)
    expect(caps({ WALGIT_ADMIN: '0' }).admin).toBe(false)
    expect(caps({ WALGIT_ADMIN: '1' }).admin).toBe(true)
    expect(caps({ WALGIT_ADMIN: 'true' }).admin).toBe(true)
  })

  test('turning on scoped tokens does not turn on the admin routes', () => {
    // The flag is independent of every other capability.
    expect(caps({ WALGIT_TOKEN_PUBLIC_KEYS: 'x' }).admin).toBe(false)
    expect(caps({ WALGIT_MERGE: '1' }).admin).toBe(false)
  })
})

/** A server that asks for a credential and names keys (docs/adr/0032). */
describe('admittedKeys', () => {
  const ON: CapabilityEnv = {
    WALGIT_SIGNER_LISTS: '1',
    WALGIT_PUSH_CERT_SEED: 'nonce-seed',
    WALGIT_PRIVATE_REPOS: 'read-seed',
    WALGIT_ADMITTED_KEYS: `SHA256:${'a'.repeat(43)}`,
  }

  test('is on with the setting and everything it needs, and namesCanBePrivate stays off', () => {
    expect(caps(ON).admittedKeys).toBe(true)
    expect(caps(ON).namesCanBePrivate).toBe(false)
  })

  test('is off with anything missing, with no fingerprint, and on a public server', () => {
    for (const name of Object.keys(ON) as (keyof CapabilityEnv)[]) {
      expect(caps({ ...ON, [name]: undefined }).admittedKeys).toBe(false)
    }
    expect(caps({ ...ON, WALGIT_ADMITTED_KEYS: 'not-a-key' }).admittedKeys).toBe(false)
    expect(caps({ ...ON, WALGIT_PUBLIC: '1' }).admittedKeys).toBe(false)
  })
})
