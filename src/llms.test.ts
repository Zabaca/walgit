/**
 * `/llms.txt` (`shared/llms.ts`).
 *
 * The long document for the same audience `GET /` serves tersely. Rendering is
 * pure, so it is tested here with the rest of the suite rather than behind a
 * Workers runtime — the same arrangement as `landing.test.ts`.
 *
 * What is asserted is the property that makes two documents safe to have: a
 * limit this deployment does not enforce cannot appear in either of them.
 */

import { describe, expect, test } from 'bun:test'

import { capabilitiesFrom, type CapabilityEnv } from '../shared/capabilities'
import { flagEnabled } from '../shared/policy'
import { pushCertSeed, signedPushEnabled } from '../shared/provenance'
import { MAX_REFS_PER_ENTRY, MAX_WATCH_ENTRIES } from '../shared/events'
import { renderLlms, wantsLlms } from '../shared/llms'
import { operatorFrom, type OperatorEnv } from '../shared/operator'
import { CHALLENGE_PATH, READ_CHALLENGE_NAMESPACE, SIGNERS_REF } from '../shared/protocol'
import { renderInstructions } from '../shared/instructions'

const HOST = 'agentgit.zabaca.com'

/**
 * Fixtures are ENVIRONMENTS read through `capabilitiesFrom`, never
 * `Capabilities` literals: two of the booleans are two readings of one flag, so
 * a literal can spell a deployment that cannot exist — a name that can be
 * claimed on a host where nothing can sign — and this manual's whole job is to
 * describe deployments that do.
 */
const caps = (env: CapabilityEnv) => capabilitiesFrom(env)
const OPEN: CapabilityEnv = { WALGIT_PUBLIC: '1', WALGIT_APPEND_ONLY: '1' }
const LIMITS: CapabilityEnv = {
  WALGIT_RETENTION_HOURS: '24',
  WALGIT_MAX_PUSH_BYTES: String(99 * 1024 * 1024),
  WALGIT_MAX_REPO_BYTES: String(250 * 1024 * 1024),
}
const EVENTS: CapabilityEnv = {
  WALGIT_EVENTS_URL: `https://${HOST}`,
  WALGIT_EVENTS_TOKEN: 'events',
}
const SEED: CapabilityEnv = { WALGIT_PUSH_CERT_SEED: 'nonce-seed' }
const GATE: CapabilityEnv = { WALGIT_SIGNER_LISTS: '1' }

/** Open and append-only, enforcing and offering nothing else. */
const BASE = caps(OPEN)

describe('wantsLlms', () => {
  test('answers GET and HEAD on the one path', () => {
    expect(wantsLlms('GET', '/llms.txt')).toBe(true)
    expect(wantsLlms('HEAD', '/llms.txt')).toBe(true)
  })

  test('answers nothing else', () => {
    expect(wantsLlms('POST', '/llms.txt')).toBe(false)
    expect(wantsLlms('GET', '/')).toBe(false)
    expect(wantsLlms('GET', '/llms.txt/')).toBe(false)
    // A repository called `llms.txt` is reached at `/llms.txt.git/...`, so the
    // document cannot shadow one.
    expect(wantsLlms('GET', '/llms.txt.git/info/refs')).toBe(false)
  })
})

describe('renderLlms', () => {
  test('every command carries the host the request arrived on', () => {
    const doc = renderLlms('walgit.example', BASE)
    expect(doc).toContain('https://walgit.example/$NAME.git')
    expect(doc).not.toContain('agentgit.zabaca.com')
  })

  test('states only the limits this deployment enforces', () => {
    const doc = renderLlms(HOST, BASE)
    expect(doc).not.toContain('24 hours')
    expect(doc).not.toContain('per push')
    expect(doc).toContain('No credential')
    expect(doc).toContain('Refs only move forward')
  })

  test('states the ones it does', () => {
    const doc = renderLlms(HOST, caps({ ...OPEN, ...LIMITS }))
    expect(doc).toContain('deleted 24 hours after its LAST push')
    expect(doc).toContain('99 MiB (103809024 bytes)')
    expect(doc).toContain('250 MiB (262144000 bytes)')
  })

  test('a private deployment is told how to send its credential, not that it needs none', () => {
    const doc = renderLlms(HOST, caps({ WALGIT_APPEND_ONLY: '1' }))
    expect(doc).toContain('A credential is required')
    expect(doc).not.toContain('No credential')
  })

  test('an instance that permits rewrites does not claim otherwise', () => {
    const doc = renderLlms(HOST, caps({ WALGIT_PUBLIC: '1' }))
    expect(doc).not.toContain('only move forward')
  })

  test('the stream is described only where it is served', () => {
    expect(renderLlms(HOST, caps({ ...OPEN, ...EVENTS }))).toContain('_walgit/events')
    expect(renderLlms(HOST, BASE)).not.toContain('_walgit/events')
    expect(renderLlms(HOST, BASE)).not.toContain('merge-tree')
  })

  test('signing is described only where a seed turns it on', () => {
    const on = renderLlms(HOST, caps({ ...OPEN, ...SEED }))
    expect(on).toContain('--signed=if-asked')
    expect(on).toContain('_walgit/provenance')
    // With no seed the host does not advertise `push-cert` at all, so every
    // word of it goes — the flag, the config, the endpoint and the vocabulary.
    const off = renderLlms(HOST, BASE)
    for (const claim of [
      '--signed',
      'signingkey',
      'push certificate',
      'fingerprint',
      'Signer',
      'provenance',
    ]) {
      expect(off).not.toContain(claim)
    }
  })

  test('recommends the form that is correct against every host', () => {
    const doc = renderLlms(HOST, caps({ ...OPEN, ...SEED }))
    expect(doc).toContain('--signed=if-asked')
    // `=yes` appears only as the thing NOT to use, and the sentence saying so
    // is what stops an agent copying it out of the surrounding prose.
    expect(doc.replace(/\s+/g, ' ')).toContain('Use `--signed=if-asked`, not `--signed=yes`.')
  })

  test('says what a fingerprint is taken to mean, and what it is not', () => {
    const doc = renderLlms(HOST, caps({ ...OPEN, ...SEED })).replace(/\s+/g, ' ')
    // The identity is a key. Saying so is what stops a reader treating a
    // fingerprint as an account this host does not have.
    expect(doc).toContain('not a person and not an account')
    expect(doc).toContain('no list of allowed signers')
    expect(doc).toContain('Unsigned pushes are ordinary')
    // And the half a reader is likeliest to assume wrongly: signing buys
    // nothing, so an anonymous push is not a second-class one.
    expect(doc).toContain('buys no access')
  })

  test('stops saying signing refuses nothing once the gate can refuse', () => {
    // The manual promised, in this very paragraph, that "if provenance ever
    // starts refusing things, it will say so on this page first". This is that
    // page keeping its word: it is not the feature's documentation, only the
    // removal of the three sentences the gate makes false.
    const doc = renderLlms(HOST, caps({ ...OPEN, ...SEED, ...GATE })).replace(/\s+/g, ' ')
    expect(doc).toContain('Signer List')
    expect(doc).toContain('refs/walgit/signers')
    expect(doc).not.toContain('refuses nothing on the strength of it')
    expect(doc).not.toContain('no list of allowed signers')
    expect(doc).not.toContain('no name is owned by the key that first pushed it')
    // What is still true is still said: reads are not gated by any of it.
    expect(doc).toContain('world-readable')
  })

  /**
   * The credential bullet, which is the first thing in the document about write
   * access and the last one still promising it unconditionally.
   *
   * Read from `signerLists` ALONE, unlike `## Hold a name` below: that section
   * teaches an agent to claim a name and must not do so where nothing can sign,
   * whereas this only says what `pre-receive` refuses — and `pre-receive`
   * refuses on this flag by itself.
   */
  test('the credential bullet stops promising world-writability', () => {
    const doc = renderLlms(HOST, caps({ ...OPEN, ...GATE }))
    expect(doc).not.toContain('world-readable and world-writable')
    const flat = doc.replace(/\s+/g, ' ')
    expect(flat).toContain('a name that has not written a **Signer List** takes a push from anyone')
    // The unclaimed name is still the ordinary case, and the document says so
    // rather than leaving an agent to assume the gate is everywhere.
    expect(flat).toContain('which is every name until someone writes one')
    // Reads, and the warning, are untouched.
    expect(doc).toContain('world-readable')
    expect(doc).toContain('Do not push a secret.')
  })

  test('and with the flag off it is the sentence it has always been', () => {
    const doc = renderLlms(HOST, BASE)
    expect(doc).toContain(
      'Everything here is world-readable and world-writable. Do not push a secret.',
    )
  })

  /**
   * The append-only bullet says the same thing one line later — *"safe to hand
   * a repository to a stranger: they can build on it"* — so correcting only the
   * credential bullet would leave the two adjacent entries disagreeing, and an
   * agent reading the list top to bottom would get both readings.
   */
  test('the append-only bullet beside it stops making the same promise', () => {
    const off = renderLlms(HOST, BASE)
    expect(off).toContain('safe to hand a repository to a stranger')

    const on = renderLlms(HOST, caps({ ...OPEN, ...GATE }))
    expect(on).not.toContain('safe to hand a repository to a stranger')
    expect(on).toContain('safe to hand an unclaimed name to a stranger')
    // Untouched: what append-only itself guarantees.
    expect(on).toContain('Adding a commit or a branch is always allowed.')
  })

  /**
   * "Put a random suffix on the name" is advice about a collision the agent
   * cannot see coming. `ls-remote` is the one read that answers the question
   * before the push, so it belongs beside the bullet that raises it, under the
   * same heading and above the first push command.
   */
  test('says how to find out whether a name is free, before the first push', () => {
    const doc = renderLlms(HOST, BASE)
    expect(doc).toContain(`git ls-remote https://${HOST}/$NAME.git`)

    const beforeYouPush = doc.slice(
      doc.indexOf('## Before you push'),
      doc.indexOf('## Push something you already have'),
    )
    expect(beforeYouPush).toContain('git ls-remote')
    // The three outcomes, in the terms the shell reports them in.
    expect(beforeYouPush).toContain('exit 0')
    expect(beforeYouPush).toContain('free')
    expect(beforeYouPush).toContain('taken')
    // A read is not a hold. Nothing here reserves anything.
    expect(beforeYouPush).toContain('not a reservation')
  })

  test('and on a host where a name can be kept private, 401 is an answer too', () => {
    const open = renderLlms(HOST, BASE)
    expect(open).not.toContain('401')

    const closed = renderLlms(
      HOST,
      caps({ ...OPEN, ...SEED, ...GATE, WALGIT_PRIVATE_REPOS: 'read-seed' }),
    )
    expect(
      closed.slice(
        closed.indexOf('## Before you push'),
        closed.indexOf('## Push something you already have'),
      ),
    ).toContain('401')
  })

  /**
   * A credentialed host answers 401 to every unauthenticated read, so the
   * unadorned URL would report every name on it as taken.
   */
  test('and on a credentialed host the check carries the credential a clone carries', () => {
    const doc = renderLlms(HOST, caps({ WALGIT_APPEND_ONLY: '1' }))
    expect(doc).toContain(`git ls-remote https://walgit:$TOKEN@${HOST}/$NAME.git`)
  })

  test('is markdown a model can skim by its headings', () => {
    const doc = renderLlms(HOST, caps({ ...OPEN, ...EVENTS }))
    const headings = doc.split('\n').filter((l) => l.startsWith('#'))
    expect(headings.length).toBeGreaterThan(5)
    expect(doc.startsWith('# ')).toBe(true)
  })
})

/**
 * Holding a name, taught here and nowhere else.
 *
 * ADR-0012 put discovery in this document and in the refusal itself: `GET /` is
 * read mid-task against a byte budget, and ownership's failure lands on our
 * server, in our words, at the moment it is relevant. So this is the only place
 * an agent can learn a name is holdable BEFORE it is refused for pushing to
 * somebody else's — which is the whole reason the section exists.
 */
describe('the section that teaches a name can be held', () => {
  const HELD = caps({ ...OPEN, ...SEED, ...GATE })

  test('claiming, granting, revoking and reading are each one command or one commit', () => {
    const doc = renderLlms(HOST, HELD)
    expect(doc).toContain('## Hold a name')
    expect(doc).toContain(SIGNERS_REF)
    // The file, spelled the way `src/signers.ts` refuses with — the manual and
    // the refusal must not describe two different files.
    expect(doc).toContain('a file called `signers`')
    expect(doc).toContain('ssh-keygen -lf')
    // A key file that is not there must stop the recipe: the alternative is a
    // half-written list that claims the name with one key, which is the exact
    // shape the subsection below it exists to talk an agent out of.
    expect(doc).toContain('set -e -o pipefail')
    // Reading a list is git, not an endpoint anyone had to invent — but
    // `ls-remote` answers "claimed?" and never "by whom", and a clone does not
    // fetch `refs/walgit/*`, so the command that prints the keys is here too.
    expect(doc).toContain('git ls-remote')
    expect(doc).toContain('git cat-file -p FETCH_HEAD:signers')
    expect(doc).toContain('"claim":{"signers"')
    const flat = doc.replace(/\s+/g, ' ')
    expect(flat).toContain('adding a line grants, removing one revokes')
    // The rule that decides whether a just-granted agent should retry.
    expect(flat).toContain('A grant governs the NEXT push')
  })

  // The step the recipe would otherwise break silently: the document's own
  // earlier example pushes a branch unsigned, and that push is refused from the
  // moment the list lands. An agent told how to claim a name and not told this
  // has been handed a working command and a broken one.
  test('says what claiming a name costs every push after it', () => {
    const flat = renderLlms(HOST, HELD).replace(/\s+/g, ' ')
    expect(flat).toContain('must carry a signature from a key the list names')
    expect(flat).toContain('Only the founding push is free')
  })

  test('says a list may hold more than one key, and what one key costs', () => {
    const flat = renderLlms(HOST, HELD).replace(/\s+/g, ' ')
    expect(flat).toContain('List two keys')
    expect(flat).toContain('There is no recovery for a lost key')
    expect(flat).toContain('the one-key list is the shape most agents write')
  })

  // The one rendered sentence in the section: idle expiry is a way back from a
  // lost key on a deployment that collects, and there is none on one that does
  // not. Claiming either on the wrong deployment is the drift this file exists
  // to catch, arriving in the sentence with the highest cost of being wrong.
  test('and that the way back is idle expiry, only where a deployment has one', () => {
    const collecting = renderLlms(
      HOST,
      caps({ ...OPEN, ...SEED, ...GATE, WALGIT_RETENTION_HOURS: '24' }),
    ).replace(/\s+/g, ' ')
    expect(collecting).toContain('24 hours without a push collects the repository')
    const forever = renderLlms(HOST, HELD)
    expect(forever).toContain('A lost key ends the name')
    expect(forever).not.toContain('collects the repository')
  })

  // Revocation is where the section is most tempted to promise append-only,
  // which is its own flag: on a deployment that permits rewrites, a listed key
  // can delete what a revoked one pushed, so the guarantee is not the host's to
  // make. The revocation half is true either way and is stated either way.
  test('promises append-only about a revoked key only where it is enforced', () => {
    const flat = (appendOnly: boolean) =>
      renderLlms(
        HOST,
        caps({
          WALGIT_PUBLIC: '1',
          ...(appendOnly ? { WALGIT_APPEND_ONLY: '1' } : {}),
          ...SEED,
          ...GATE,
        }),
      ).replace(/\s+/g, ' ')
    expect(flat(true)).toContain('nothing it pushed can be taken away afterwards')
    expect(flat(false)).not.toContain('nothing it pushed can be taken away afterwards')
    for (const on of [true, false]) {
      expect(flat(on)).toContain('revoking it undoes nothing that key already pushed')
    }
  })

  test('names the two lists that are refused, on any repository', () => {
    const flat = renderLlms(HOST, HELD).replace(/\s+/g, ' ')
    expect(flat).toContain('refused on claimed and unclaimed names alike')
    expect(flat).toContain('deleting the ref is the empty case')
  })

  test('with the flag off, nothing in the document mentions holding a name', () => {
    const doc = renderLlms(
      HOST,
      caps({
        ...OPEN,
        ...EVENTS,
        ...SEED,
        WALGIT_RETENTION_HOURS: '24',
        WALGIT_MAX_PUSH_BYTES: '1024',
        WALGIT_MAX_REPO_BYTES: '2048',
      }),
    )
    expect(doc).not.toContain('Hold a name')
    expect(doc).not.toContain(SIGNERS_REF)
    expect(doc).not.toContain('Signer List')
  })

  // `WALGIT_SIGNER_LISTS` without `WALGIT_PUSH_CERT_SEED` is a misconfiguration
  // the gate deliberately does not paper over: nothing can sign, so every push
  // to a claimed name is refused as unsigned. Teaching an agent to claim one
  // there would hand it a command that cannot work.
  test('and with no seed to sign against, it is not taught either', () => {
    const doc = renderLlms(HOST, caps({ ...OPEN, ...GATE }))
    expect(doc).not.toContain('Hold a name')
    expect(doc).not.toContain(SIGNERS_REF)
  })
})

/**
 * Keeping a name private, taught here and nowhere else (docs/adr/0026).
 *
 * The same arrangement ownership got, for the same reasons: `GET /` is three
 * bytes under its budget and takes nothing, the refusal teaches whoever hit it,
 * and this teaches whoever came looking first. What makes it worth a section
 * rather than a sentence is that the file's rules differ from the Signer
 * List's in two places an agent will get wrong — an empty list is VALID, and
 * Signers read without being listed — and that reading one needs a credential
 * helper nothing else here needs.
 */
describe('the section that teaches a name can be kept private', () => {
  const PRIVATE: CapabilityEnv = { WALGIT_PRIVATE_REPOS: 'read-seed' }
  const CLOSED = caps({ ...OPEN, ...SEED, ...GATE, ...PRIVATE })

  test('names the file, beside the one ownership writes, on the same ref', () => {
    const doc = renderLlms(HOST, CLOSED)
    expect(doc).toContain('## Keep a name private')
    // Spelled the way `src/private.ts` reads it and the way `CONTEXT.md`
    // defines it — the manual, the parser and the glossary describe one file.
    expect(doc).toContain('a file called `readers`')
    expect(doc).toContain(SIGNERS_REF)
  })

  test('states the two rules that differ from a Signer List', () => {
    const flat = renderLlms(HOST, CLOSED).replace(/\s+/g, ' ')
    // An empty Signer List is refused; an empty Reader List is the spelling of
    // "private, and only I read it", which is the shape most agents want.
    expect(flat).toContain('An empty Reader List is valid')
    expect(flat).toContain('Signers read without being listed')
    // The handoff: a reader who may read and may not write.
    expect(flat).toContain('list them in `readers` and not in `signers`')
  })

  test('names the helper and the two config lines that make git need nothing typed', () => {
    const doc = renderLlms('walgit.example', CLOSED)
    expect(doc).toContain(
      "git config --global --replace-all credential.https://walgit.example.helper ''\n" +
        "git config --global --add credential.https://walgit.example.helper '!agentgit credential'",
    )
    // And the mechanism underneath it, for a reader who would rather not
    // install anything: the nonce endpoint and the signing namespace.
    expect(doc).toContain(CHALLENGE_PATH)
    expect(doc).toContain(`ssh-keygen -Y sign -n ${READ_CHALLENGE_NAMESPACE}`)
  })

  // The gate catches the pusher too: `info/refs?service=git-receive-pack` is
  // an advertisement of every ref and oid, so `src/http.ts` refuses it — and
  // git relays none of the 401's body, it asks for a username instead. An
  // agent that reads only this section must learn that before it writes
  // `readers`, not from a prompt afterwards.
  test('says a push to a Private name needs the same helper, before `readers` is written', () => {
    const doc = renderLlms('walgit.example', CLOSED)
    const flat = doc.replace(/\s+/g, ' ')
    expect(flat).toContain('your own pushes are gated too')
    expect(flat).toContain("could not read Username for 'https://walgit.example'")
    // The ordering, and the line itself, inside the section that teaches the
    // Reader List — not two screens away under *Read one*.
    const section = doc.slice(doc.indexOf('## Keep a name private'), doc.indexOf('### Read one'))
    expect(section).toContain(
      "git config --global --replace-all credential.https://walgit.example.helper ''\n" +
        "git config --global --add credential.https://walgit.example.helper '!agentgit credential'",
    )
    expect(section.replace(/\s+/g, ' ')).toContain('before** you write `readers`')
  })

  // git eats the refusal walgit wrote, so the only string an agent has to grep
  // for is git's own. `If a push is refused` is where it will look.
  test('maps git own username failure to the Private name it means, where refusals are explained', () => {
    const doc = renderLlms('walgit.example', CLOSED)
    const section = doc.slice(doc.indexOf('## If a push is refused'))
    expect(section).toContain("could not read Username for 'https://walgit.example'")
    expect(section.replace(/\s+/g, ' ')).toContain(
      'this name is Private and you have no credential helper configured',
    )
    // And it is privacy's sentence: a deployment where no name can be Private
    // has no such failure to explain.
    const open = renderLlms('walgit.example', caps({ ...OPEN, ...SEED, ...GATE }))
    expect(open).not.toContain('could not read Username')
  })

  // The sentence ownership's section states unconditionally today. A document
  // that teaches a Reader List and still says reads are gated by none of it is
  // contradicting itself two screens apart.
  test('withdraws the promise that reads are gated by nothing', () => {
    const flat = renderLlms(HOST, CLOSED).replace(/\s+/g, ' ')
    expect(flat).not.toContain('Reads are gated by none of this')
    expect(flat).not.toContain('Reads are never gated')
    expect(flat).not.toContain('Not private: everything here is readable by everyone')
    const open = renderLlms(HOST, caps({ ...OPEN, ...SEED, ...GATE })).replace(/\s+/g, ' ')
    expect(open).toContain('Reads are gated by none of this')
  })

  test('with no seed, nothing in the document mentions privacy or the helper', () => {
    const doc = renderLlms(HOST, caps({ ...OPEN, ...LIMITS, ...EVENTS, ...SEED, ...GATE }))
    expect(doc).not.toContain('Keep a name private')
    expect(doc).not.toContain('readers')
    expect(doc).not.toContain('Reader List')
    expect(doc).not.toContain('agentgit credential')
  })

  // The seed without a claimable name is the misconfiguration `namesCanBePrivate`
  // exists to refuse: a Reader List lives in the Signer List's tree and is
  // written by a push that list judged, so on a name anyone may write to it
  // protects nothing. Teaching it there would hand an agent a file the next
  // stranger can rewrite.
  test('and the seed alone does not turn it on', () => {
    for (const env of [
      { ...OPEN, ...PRIVATE },
      { ...OPEN, ...GATE, ...PRIVATE },
    ]) {
      const doc = renderLlms(HOST, caps(env))
      expect(doc).not.toContain('Keep a name private')
      expect(doc).not.toContain('Reader List')
    }
  })

  /**
   * Nor does a deployment whose front door already takes a token.
   *
   * The Read Challenge is Basic auth in the one `authorization` header that
   * deployment's token occupies, and the token gate answers first — so the
   * exchange this section documents cannot be performed there by anyone. The
   * document that would teach it is the document that must not.
   */
  test('and a credentialed deployment is not taught an exchange it cannot make', () => {
    const doc = renderLlms(HOST, caps({ ...SEED, ...GATE, ...PRIVATE }))
    expect(doc).toContain('A credential is required')
    expect(doc).not.toContain('Keep a name private')
    expect(doc).not.toContain('agentgit credential')
    expect(doc).not.toContain('http.extraHeader')
    // Ownership is untouched by it: a push carries its certificate in the
    // pack, not in the header the deployment token arrives in.
    expect(doc).toContain('## Hold a name')
  })

  // The stream is a read — ADR-0009 made an event a strict subset of a fetch —
  // so a document promising a public stream two screens under a section saying
  // a watch is refused without a listed key is contradicting itself.
  test('and the event stream stops being promised to everyone', () => {
    const flat = renderLlms(
      HOST,
      caps({ ...OPEN, ...SEED, ...GATE, ...PRIVATE, ...EVENTS }),
    ).replace(/\s+/g, ' ')
    expect(flat).not.toContain('A public deployment has a public stream')
    expect(flat).toContain('refused whole rather than silently narrowed')
    const open = renderLlms(HOST, caps({ ...OPEN, ...SEED, ...GATE, ...EVENTS }))
    expect(open).toContain('A public deployment has a public stream')
  })
})

/**
 * The drift this file exists to prevent.
 *
 * The Worker decides what to CLAIM and the container decides what to ENFORCE.
 * When those two read the same variable with two different predicates, the
 * document is one spelling away from lying — which is how `WALGIT_APPEND_ONLY`
 * came to be read as `1` on one side and `1 || true` on the other.
 */
describe('flagEnabled is the one predicate both halves use', () => {
  test('accepts what the push path accepts', () => {
    expect(flagEnabled('1')).toBe(true)
    expect(flagEnabled('true')).toBe(true)
  })

  test('and nothing else', () => {
    expect(flagEnabled('0')).toBe(false)
    expect(flagEnabled('')).toBe(false)
    expect(flagEnabled(undefined)).toBe(false)
    expect(flagEnabled('yes')).toBe(false)
  })
})

/**
 * The split only pays if the two documents diverge.
 *
 * They were within 150 bytes of each other when `/llms.txt` was first written,
 * which is a reformat rather than a split: the terse document had paid nothing
 * and the long one had bought nothing. These assert the shape the split is for.
 */
describe('the two documents earn their separation', () => {
  test('the long version is substantially longer than the terse one', () => {
    // Every capability on, which is the only version of this test worth
    // having: the budget has to hold for the deployment that claims the most,
    // and each feature so far has arrived believing it was "just three lines".
    const everything = caps({ ...OPEN, ...LIMITS, ...EVENTS, ...SEED, ...GATE })
    const long = renderLlms(HOST, everything)
    const terse = renderInstructions(`https://${HOST}`, everything)
    expect(long.length).toBeGreaterThan(terse.length * 1.8)
    // The terse one is what an agent pays for mid-task, so it has a budget.
    expect(terse.length).toBeLessThan(3000)
  })

  test('the terse one hands off rather than repeating', () => {
    const terse = renderInstructions(`https://${HOST}`, caps({ WALGIT_PUBLIC: '1', ...EVENTS }))
    expect(terse).toContain('/llms.txt')
    // The things that moved out stay out.
    expect(terse).not.toContain('merge-tree')
    expect(terse).not.toContain('Bun.spawnSync')
  })

  test('the caps it prints are the caps the fan-out enforces', () => {
    const doc = renderLlms(HOST, caps({ ...OPEN, ...EVENTS }))
    expect(doc).toContain(`${MAX_WATCH_ENTRIES} repositories`)
    expect(doc).toContain(`${MAX_REFS_PER_ENTRY} refs`)
  })
})

/**
 * The seed is the capability, and both halves read it the same way.
 *
 * `WALGIT_PUSH_CERT_SEED` is what the container writes onto every repository
 * as `receive.certNonceSeed`, which is the only thing that makes
 * `git-receive-pack` advertise `push-cert`. If the Worker read it with a
 * second predicate, a document could offer signing on a host whose git refuses
 * it — the `WALGIT_APPEND_ONLY` drift again, with a worse failure mode,
 * because the agent finds out only after writing the push.
 */
describe('signedPushEnabled is the one reading of the seed', () => {
  test('a configured seed is the capability, whatever it spells', () => {
    expect(signedPushEnabled('a-long-random-seed')).toBe(true)
    // Not a boolean variable: `0` and `false` are perfectly good seeds, and
    // reading them as "off" would silently disable a configured deployment.
    expect(signedPushEnabled('false')).toBe(true)
    expect(pushCertSeed('  spaced  ')).toBe('spaced')
  })

  test('unset and blank are both "this deployment does not take one"', () => {
    expect(signedPushEnabled(undefined)).toBe(false)
    expect(signedPushEnabled('')).toBe(false)
    expect(signedPushEnabled('   ')).toBe(false)
    expect(pushCertSeed('')).toBeNull()
  })
})

/**
 * Proposals (docs/adr/0018) — taught where an agent that has work for somebody
 * else's name goes looking, and nowhere else.
 */
describe('Propose a change', () => {
  const PROPOSALS: CapabilityEnv = { WALGIT_PROPOSALS: '1' }
  const OPEN_PROPOSALS = caps({ ...OPEN, ...SEED, ...GATE, ...PROPOSALS })

  test('the section names the ref, the rule and how a Proposal is updated', () => {
    const text = renderLlms(HOST, OPEN_PROPOSALS)
    expect(text).toContain('## Propose a change')
    expect(text).toContain('refs/walgit/proposals/')
    // Whoever may read may propose: there is no third list to join.
    expect(text).toContain('read')
    // A taken id is refused, and updating one is a fast-forward to the same ref.
    expect(text).toContain('fast-forward')
  })

  test('asking to be listed is a Proposal of the Signer List itself', () => {
    const text = renderLlms(HOST, OPEN_PROPOSALS)
    // The recipe a stranger can act on alone, and the ref it is pushed to.
    expect(text).toContain('refs/walgit/proposals/walgit/signers/')
    expect(text).toContain('refs/walgit/signers')
    // It asks: the list moves only when a listed key accepts.
    expect(text).toContain('Signer')
  })

  test('and says nothing at all where the capability is off', () => {
    for (const env of [OPEN, { ...OPEN, ...SEED, ...GATE }, { ...OPEN, ...PROPOSALS }]) {
      const text = renderLlms(HOST, caps(env))
      expect(text).not.toContain('## Propose a change')
      // And no door to a namespace this deployment does not take.
      expect(text).not.toContain('refs/walgit/proposals/')
    }
  })
})

/**
 * The manual says what the page says, in the order the page says it.
 *
 * Two documents for one deployment can differ in length and in tone — that is
 * the whole arrangement between them — but not in what is true. The page's
 * launch answers are the name, what the service is for, and who is answerable
 * for it; an agent that read only the manual would otherwise be told about a
 * host with no operator.
 */
describe('who runs this, in the manual', () => {
  const RUN: OperatorEnv = {
    WALGIT_OPERATOR: 'Zabaca',
    WALGIT_CONTACT: 'abuse@zabaca.com',
  }
  const COLLECTS = caps({ ...OPEN, WALGIT_RETENTION_HOURS: '24' })

  test('the opening names agentgit and what it is for', () => {
    const opening = renderLlms(HOST, COLLECTS, operatorFrom(RUN)).split('## ')[0] ?? ''
    expect(opening).toContain('agentgit')
    expect(opening).toContain('Scratch repositories')
    expect(opening).toContain('handing work to another agent')
  })

  test('the operator, the contact and the window are one section', () => {
    const doc = renderLlms(HOST, COLLECTS, operatorFrom(RUN))
    const section = doc.split('## Who runs this')[1]?.split('\n## ')[0] ?? ''
    expect(section).toContain('Zabaca')
    expect(section).toContain('abuse@zabaca.com')
    expect(section).toContain('24 hours')
    // The page puts the block last, after the roadmap; the manual puts it in
    // the same place, before the closing summary.
    expect(doc.indexOf('## Who runs this')).toBeGreaterThan(doc.indexOf('## If a push is refused'))
    expect(doc.indexOf('## Who runs this')).toBeLessThan(doc.indexOf('## What this is not'))
  })

  test('a deployment that names nobody carries no section at all', () => {
    expect(renderLlms(HOST, COLLECTS, operatorFrom({}))).not.toContain('## Who runs this')
  })

  test('with no retention the section states no window', () => {
    const doc = renderLlms(HOST, caps(OPEN), operatorFrom(RUN))
    const section = doc.split('## Who runs this')[1]?.split('\n## ')[0] ?? ''
    expect(section).toContain('abuse@zabaca.com')
    expect(section).not.toContain('24 hours')
  })
})

describe('renderLlms: per-source limits', () => {
  test('a per-source limit this deployment does not enforce is not stated', () => {
    const doc = renderLlms(HOST, BASE)
    expect(doc).not.toContain('per client')
  })

  test('each configured limit is stated with its window', () => {
    const doc = renderLlms(
      HOST,
      caps({
        ...OPEN,
        WALGIT_MAX_NEW_REPOS_PER_SOURCE: '20',
        WALGIT_MAX_PUSHES_PER_SOURCE: '300',
        WALGIT_MAX_PUSH_BYTES_PER_SOURCE: String(1024 * 1024 * 1024),
        WALGIT_RATE_WINDOW_SECONDS: '3600',
      }),
    )
    expect(doc).toContain('20 new repositories per client per hour')
    expect(doc).toContain('300 pushes per client per hour')
    expect(doc).toContain('1 GiB (1073741824 bytes) per client per hour')
  })

  test('a deployment that verifies scoped tokens says the limit is per tenant', () => {
    const doc = renderLlms(
      HOST,
      caps({
        ...OPEN,
        WALGIT_MAX_PUSHES_PER_SOURCE: '300',
        WALGIT_TOKEN_PUBLIC_KEYS: 'a'.repeat(43),
      }),
    )
    expect(doc).toContain('300 pushes per tenant or client per hour')
    expect(doc).toContain("A tenant is your scoped token's `sub` claim")
  })
})

/**
 * The web view, in the manual.
 *
 * Advertised from `caps.web` like everything else here, and for the sharper
 * reason the stream is: a document that told an agent to read
 * `https://<host>/repos` on a deployment with the capability off would be
 * naming a path the Worker does not claim at all.
 */
describe('the repository list, in the manual', () => {
  test('is named only where it is served', () => {
    const on = renderLlms(HOST, caps({ WALGIT_PUBLIC: '1', WALGIT_WEB: '1' }))
    expect(on).toContain('/repos')
    expect(renderLlms(HOST, caps({ WALGIT_PUBLIC: '1' }))).not.toContain('/repos')
    expect(renderLlms(HOST, caps({}))).not.toContain('/repos')
  })
})

describe('the claimed window', () => {
  const RUN: OperatorEnv = { WALGIT_OPERATOR: 'Zabaca', WALGIT_CONTACT: 'abuse@zabaca.com' }
  const CLAIMED = caps({
    ...OPEN,
    ...SEED,
    ...GATE,
    WALGIT_RETENTION_HOURS: '24',
    WALGIT_CLAIMED_RETENTION_HOURS: '168',
  })

  test('is stated in the limits, the lost-key sentence and the summary', () => {
    const doc = renderLlms(HOST, CLAIMED, operatorFrom(RUN)).replace(/\s+/g, ' ')
    expect(doc).toContain('A claimed name (see Ownership below) is kept 7 days instead.')
    // A lost key is a claimed name's problem, so its window is the claimed one.
    expect(doc).toContain('7 days without a push collects the repository')
    expect(doc).toContain('collected 24 hours after its last push (7 days once claimed)')
    expect(doc).toContain('a repository is collected (7 days once claimed).')
  })

  test('is absent where a claim buys nothing', () => {
    const doc = renderLlms(
      HOST,
      caps({ ...OPEN, ...SEED, ...GATE, WALGIT_RETENTION_HOURS: '24' }),
      operatorFrom(RUN),
    )
    expect(doc).not.toContain('once claimed')
    expect(doc).not.toContain('7 days')
  })
})

describe('a server that admits keys (docs/adr/0032)', () => {
  const KEYED: CapabilityEnv = {
    WALGIT_SIGNER_LISTS: '1',
    WALGIT_PUSH_CERT_SEED: 'nonce-seed',
    WALGIT_PRIVATE_REPOS: 'read-seed',
    WALGIT_TOKEN_PUBLIC_KEYS: 'k',
    WALGIT_PROPOSALS: '1',
    WALGIT_EVENTS_URL: 'https://walgit.example',
    WALGIT_EVENTS_TOKEN: 'events',
  }
  const KEY = { WALGIT_ADMITTED_KEYS: `SHA256:${'a'.repeat(43)}` }
  const flat = (env: CapabilityEnv) => renderLlms(HOST, caps(env)).replace(/\s+/g, ' ')
  const stale = [
    'It does not open a Private repository',
    'Reads are never gated',
    'Reads are gated by none of this',
    'Use the same credential a clone needs',
    'Whoever may read may propose',
    'A public deployment has a public stream',
  ]

  test('says what a key reads, with the helper lines', () => {
    const doc = flat({ ...KEYED, ...KEY })
    expect(doc).toContain('## Read with a key')
    expect(doc).toContain(`credential.https://${HOST}.helper ''`)
    expect(doc).toContain(`credential.https://${HOST}.helper '!agentgit credential'`)
    for (const sentence of stale) expect(doc).not.toContain(sentence)
  })

  test('and says nothing of it without the setting', () => {
    const doc = flat(KEYED)
    expect(doc).not.toContain('Read with a key')
    expect(doc).not.toContain('admitted')
    expect(doc).not.toContain('agentgit credential')
    for (const sentence of stale) expect(doc).toContain(sentence)
  })
})
