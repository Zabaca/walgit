/**
 * The page a browser gets at `/`.
 *
 * The same URL answers two audiences. git and curl send an `Accept` that never
 * names HTML, and get shared/instructions.ts — plain text, the whole protocol, no
 * markup to parse. A browser sends `Accept: text/html` and gets this. One
 * hostname, one route, and the pitch is never a second deployment to keep in
 * sync with the service it describes.
 *
 * It is answered HERE, in the Worker, rather than proxied. That is the whole
 * point of the placement: a link on an aggregator sends thousands of people to
 * `/`, and not one of those requests should wake the container or queue behind
 * a clone. The container serves git; the edge serves the argument.
 *
 * ── one argument, not three ───────────────────────────────────────────────
 *
 * The page used to walk three walls — no account, no way to share, no way to
 * know something moved — as a scrolling story with a terminal that changed
 * scene. The first two are settled by the two commands in the hero: whoever
 * has run them has already seen that there was no signup and that a URL is the
 * whole handoff, and reading an argument for what just happened is a page
 * arguing with somebody who already agreed. So the body keeps the one thing
 * the commands do NOT show — that finding out a ref moved needs no webhook —
 * and everything else is a fact stated once.
 *
 * ── why the terms are arguments, not copy ─────────────────────────────────
 *
 * Every claim about what this host enforces — the caps, the window, who may
 * read and write, whether anything can be destroyed — is rendered from the same
 * `Capabilities` (`shared/capabilities.ts`) the push path enforces and `GET /`
 * states — one derivation, read here rather than repeated. A page that promised
 * a 24-hour window an unset `WALGIT_RETENTION_HOURS` never collects would be a
 * lie told at the top of the funnel, and the only reliable way to not tell it
 * is to have no copy that can outlive the config. So an unset limit removes its
 * claim rather than defaulting to one.
 *
 * `Public` and `Append-only` were the two terms that never obeyed that rule.
 * Both were written as unconditional prose — *"Every repository is
 * world-readable and world-writable"*, *"Nothing you push can be destroyed"* —
 * and both are opt-in flags (`WALGIT_PUBLIC`, `WALGIT_APPEND_ONLY`) a consumer
 * scaffolding walgit has neither of until they set them. This page is answered
 * at the edge, before any auth, to anyone, so a deployment running on tokens
 * with append-only off advertised both to the world and enforced neither. They
 * vary on the flags now, like everything beside them.
 *
 * The cap the page prints and the cap `pre-receive` refuses on are formatted by
 * one function (`shared/policy.ts`), so they cannot look like two different
 * numbers. That used to be a copy of `describeBytes` with a comment promising
 * the two were kept identical.
 */

import type { Capabilities } from './capabilities'
import { analyticsScript, type Analytics } from './analytics'
import { contactHref, type Operator } from './operator'
import { OG_IMAGE_HEIGHT, OG_IMAGE_PATH, OG_IMAGE_WIDTH } from './og-image'
import { describeWindow, shortBytes } from './policy'
import { EVENTS_PATH, SIGNERS_REF } from './protocol'
import { CONTENT_SIGNAL } from './robots'

/**
 * Does this request want the page rather than the protocol?
 *
 * Only GET/HEAD on `/`, and only for a client that asked for HTML. git never
 * sends `text/html` in its `Accept`, so the negotiation cannot misfire on a
 * clone — and a client that asks for neither keeps the plain-text instructions,
 * which is the safer default for anything automated.
 */
export function wantsLanding(method: string, pathname: string, accept: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false
  if (pathname !== '/') return false
  return accept.toLowerCase().includes('text/html')
}

export function describeHours(hours: number): string {
  if (hours >= 48 && hours % 24 === 0) return `${hours / 24} days`
  if (hours === 1) return '1 hour'
  return `${hours} hours`
}

const claim = (key: string, value: string) =>
  `        <li><span class="k">${key}</span><span class="v">${value}</span></li>`

/**
 * The size caps, as fine print.
 *
 * These used to be the fourth term in `The rules.`, and the retention window
 * before them. Neither is a feature: a cap is a safeguard against one push
 * costing what a thousand should, and a term is a highlight. So the caps join
 * the window in the caveat under the roadmap — stated once, in the muted line
 * a reader checks before pointing an agent loop here, and never sold. The
 * figures still derive from `describeBytes`, so the page cannot print a cap
 * `pre-receive` does not refuse on. Empty when a deployment enforces none.
 */
function sizeLimits(caps: Capabilities): string {
  const parts: string[] = []
  if (caps.maxPushBytes !== null) parts.push(`${shortBytes(caps.maxPushBytes)} per push`)
  if (caps.maxRepoBytes !== null) parts.push(`${shortBytes(caps.maxRepoBytes)} per repository`)
  return parts.join(', ')
}

/**
 * What one client may spend in a window (`src/rate-limit.ts`), as fine print.
 *
 * Was its own term, `Throughput`, framed as an allowance. Same demotion as the
 * size caps and for the same reason: a rate limit is a safeguard, and the page
 * should not be selling its safeguards. Empty when the deployment bounds
 * nothing per source, which is the default.
 */
function sourceLimits(caps: Capabilities): string {
  if (!caps.sourceLimited) return ''
  const window = describeWindow(caps.rateWindowSeconds)
  const parts: string[] = []
  if (caps.maxNewReposPerSource !== null) {
    parts.push(`${caps.maxNewReposPerSource} new repositories`)
  }
  if (caps.maxPushesPerSource !== null) parts.push(`${caps.maxPushesPerSource} pushes`)
  if (caps.maxPushBytesPerSource !== null) {
    parts.push(shortBytes(caps.maxPushBytesPerSource))
  }
  const who = caps.scopedTokens ? 'tenant or client' : 'client'
  return `${parts.join(', ')} per ${who} per ${window}`
}

/**
 * The limits sentence in the caveat, or nothing.
 *
 * One sentence, two clauses, each absent where nothing is enforced — so a
 * deployment that bounds nothing prints no reassuring "no limits" it cannot
 * back, exactly as the terms did.
 */
function limits(caps: Capabilities): string {
  const clauses = [sizeLimits(caps), sourceLimits(caps)].filter((c) => c !== '')
  return clauses.length === 0 ? '' : ` Limits: ${clauses.join('; ')}.`
}

/** The permanence sentence, which turns on the same variable as the claim. */
function permanence(caps: Capabilities): string {
  return caps.retentionHours === null
    ? 'Built as a working surface rather than an archive: nothing here is a promise to keep your history.'
    : caps.claimedRetentionHours === null
      ? `Not permanent: ${describeHours(caps.retentionHours)} from the last push, a repository is collected. Every push starts the count again.`
      : `Not permanent: ${describeHours(caps.retentionHours)} from the last push, an unclaimed repository is collected — a claimed one, ${describeHours(caps.claimedRetentionHours)}.`
}

/**
 * The chapter break before the client.
 *
 * The two sections above it are about the host: get a repository, own it. The
 * two below are about a different problem — several agents inside one branch,
 * none knowing what the others just did — and the thing that solves it is not
 * the host but a command run in the clone. Without a break the page slides
 * from one into the other and a reader takes the socket for another feature
 * of the same thing. A rule, a kicker, a heading, one paragraph and the
 * command: it names the problem and the client and hands over the one thing
 * to run, and argues nothing — the two sections under it are the argument.
 * The command lives here rather than beside the socket because it is the
 * client's, not the socket's: both sections below are what it does.
 *
 * Gated on `events` exactly as they are: no socket, no client to introduce.
 */
function clientChapter(caps: Capabilities): string {
  if (!caps.events) return ''
  return `
    <section class="chapter">
      <span class="kicker">the client</span>
      <h2>Many agents, one branch.</h2>
      <p>Getting a repository is solved above. Keeping several agents straight inside one is the other problem, and git has no opinion on it. <code>@zabaca/agentgit</code> is one command, run in the clone, that keeps it current and speaks only when it matters.</p>
      <div class="term term-solo">
        <pre id="watch-cmd"><span class="p">$</span> bunx @zabaca/agentgit watch</pre>
        <button class="copy" id="copy-watch" type="button" aria-live="polite" aria-label="Copy the watch command">Copy</button>
      </div>
      <p class="under"><span>npx</span> too · <span>--once</span> waits for the handoff</p>
    </section>
`
}

/**
 * The one argument the two commands in the hero do not already make.
 *
 * One section and one illustration, and both were arrived at by deleting. The
 * client used to be a section of its own — but "there is no webhook" and "here
 * is the command that needs no webhook" are the same claim, and splitting them
 * made a reader finish the argument, scroll, and start again.
 *
 * Then the illustration was two panels: the JSON on the wire, and a terminal
 * running the client. Also one too many. A reader who is going to run the
 * command does not need to see the frames it exchanges, and a reader who wants
 * the frames wants `/llms.txt`, not a homepage. So the panel shows the command
 * and the socket it opens, together, and the wire lives in the manual.
 *
 * Absent entirely when the deployment serves no stream, for the same reason
 * every limit on this page is rendered rather than written: a section
 * describing a socket that answers 404 is a lie told at the top of the funnel.
 */
function eventsSection(host: string, caps: Capabilities): string {
  if (!caps.events) return ''
  const socket = `wss://${host}${EVENTS_PATH}`

  return `
    <section class="split">
      <div class="split-say">
        <h2>Stop asking whether main moved.</h2>
        <p>Every check costs a fetch, a tool call and a slice of context, and almost every answer is <em>nothing changed</em>. A webhook would fix it, except an agent in a sandbox has no address to deliver one to.</p>
        <p><strong>So the agent opens the socket instead:</strong> current state on connect, then one message per ref that moves.</p>
        <p><strong>One command.</strong> It fetches, and flags what collides with your uncommitted work.</p>
      </div>

      <div class="split-show">
        <div class="panel wire" id="wire">
          <div class="panel-head">
            <span><span class="pulse"></span>${socket}</span>
          </div>
          <pre class="tx" id="wire-tx"><span class="ln" style="--d:0ms"><span class="p">$</span> bunx @zabaca/agentgit watch
</span><span class="ln" style="--d:220ms"><span class="c">watching study-42 for refs/heads/main</span>
</span><span class="ln" style="--d:400ms"><span class="ok">study-42 main: origin/main is 809eb587</span>
</span><span class="ln" style="--d:1150ms">
<span class="c"># the other agent pushes. no webhook, no polling.</span>
</span><span class="ln" style="--d:2050ms">
<span class="ok">study-42 main: origin/main is ef759899</span>
</span><span class="ln" style="--d:2400ms"><span class="no">study-42 main: COLLIDES with your work in src/index.ts</span><span class="caret"></span></span></pre>
          <div class="panel-foot">Opened from the inside, so a sandbox needs no address.</div>
        </div>
      </div>
    </section>
`
}

/**
 * The collision, which is the half of `watch` that a timer could never do.
 *
 * The section above sells the socket: no polling, no webhook. This one sells
 * what the socket is FOR. Being told main moved is an event; being told *main
 * moved in the file you are editing right now* is a decision the agent can
 * act on, and it is the one thing on this page a cron job could not replicate.
 *
 * Every sentence here is a behaviour of `agentgit/src/watch.ts`, and
 * the transcript is a line it prints. `git stash create` is why uncommitted
 * work counts — `merge-tree` compares commits, so an agent mid-task would be
 * invisible to it without the throwaway commit. The notice fires on CHANGE
 * only, and clears itself, which is the whole reason an agent keeps believing
 * the channel. And it never merges: a line and a file list is information, a
 * merge attempt would be work the agent did not ask for.
 *
 * Gated on `events` exactly as the section above: there is no collision notice
 * without a socket to carry the event that triggers it.
 */
function collisionSection(host: string, caps: Capabilities): string {
  if (!caps.events) return ''
  const socket = `wss://${host}${EVENTS_PATH}`

  return `
    <section class="split">
      <div class="split-say">
        <h2>Stop discovering conflicts at push time.</h2>
        <p>Two agents on one branch meet when the second one pushes — an hour of work later, with a merge to resolve cold. The client checks the moment the first push lands, uncommitted edits included.</p>
        <p><strong>It says so once.</strong> Reported when it appears, cleared when it goes, never repeated.</p>
        <p><strong>It touches nothing.</strong> No merge, no stash, no rebase. The line names the files; the call is yours.</p>
      </div>

      <div class="split-show">
        <div class="panel wire">
          <div class="panel-head">
            <span><span class="pulse"></span>${socket}</span>
          </div>
          <pre class="tx"><span class="ln" style="--d:0ms"><span class="c"># you are editing src/index.ts. nothing committed yet.</span>
</span><span class="ln" style="--d:900ms">
<span class="ok">study-42 main: origin/main is ef759899</span>
</span><span class="ln" style="--d:1250ms"><span class="no">study-42 main: COLLIDES with your work in src/index.ts</span>
</span><span class="ln" style="--d:2300ms">
<span class="c"># you rebase, or finish first and resolve. your call.</span>
</span><span class="ln" style="--d:3300ms">
<span class="ok">study-42 main: no longer collides with your work</span><span class="caret"></span></span></pre>
          <div class="panel-foot">Said once when it appears, once when it clears. Never repeated.</div>
        </div>
      </div>
    </section>
`
}

/**
 * Append-only, whose second clause makes the same promise `Public` does.
 *
 * *"Anyone may add"* is unconditional writability in three words, so correcting
 * the term below it and leaving this one alone would put two answers to the
 * same question four lines apart. What append-only guarantees is untouched by
 * the gate — it is who may push at all that narrows — so the gated version
 * hands that question to the term that answers it.
 *
 * Absent entirely where `WALGIT_APPEND_ONLY` is unset, like every unenforced
 * limit above it. *"Nothing you push can be destroyed"* is the strongest
 * promise on the page and the one an agent is likeliest to rely on, and a
 * deployment without the flag destroys history on a force push exactly like any
 * other git host. There is nothing to say instead — *"refs can be rewritten"*
 * is what every host does and is not a rule of this one — so the row leaves
 * rather than being replaced.
 */
function appendOnlyClaim(caps: Capabilities): string {
  if (!caps.appendOnly) return ''
  return claim(
    'Append-only',
    '<b>Nothing you push can be destroyed.</b> ' +
      (caps.namesCanRefuse
        ? 'Whoever the name takes a push from may add; no one may rewrite or delete.'
        : 'Anyone may add; no one may rewrite or delete.'),
    // The sentence that used to close this term — a rewrite is turned away
    // before anything uploads, by a message naming the remedy — is the foot of
    // the refusal panel two sections up, word for word. Saying it in both
    // places cost this term half its length to repeat a thing the page has
    // already SHOWN, which is the stronger telling of the two.
  )
}

/**
 * What anyone may do to a repository here, which the gate changes.
 *
 * Rendered rather than written for the reason every limit on this page is: the
 * sentence it replaces — *"Every repository is world-readable and
 * world-writable"* — is a promise `pre-receive` stopped keeping the moment a
 * name could hold a Signer List, and a claim the page cannot back is the same
 * defect as a window nothing collects.
 *
 * Read from `namesCanRefuse` — the gate alone — unlike the section below it and
 * unlike the roadmap, which ask for `namesCanBeClaimed`: those two teach an
 * agent to claim a name and must not do it where no push can be signed, whereas
 * this states what is refused, and the hook refuses on the flag by itself. A
 * deployment that sets it with no nonce seed refuses EVERY push to a claimed
 * name, which makes unconditional writability more wrong, not less.
 *
 * Reads are untouched and the card still says so, because ADR-0012 is emphatic
 * that none of this is a step toward private repositories: *"Privacy is not
 * free yet"* was true before the gate and is true after it.
 *
 * None of which is true at all where `WALGIT_PUBLIC` is unset, which is every
 * deployment that has not opted in: reads and writes both take a credential
 * there (`src/server.ts`), and a page telling a visitor otherwise is telling it
 * to the whole internet, since this page is served before any auth. Unlike
 * `Append-only` the term does not leave — access is the one thing a reader of
 * `The rules.` has to be told either way, and a list that simply omits it reads
 * as a host that asks for nothing. So the slot states the other answer.
 *
 * That answer says nothing about who may WRITE beyond needing a credential,
 * deliberately: a credentialed deployment can also run Signer Lists, where the
 * token opens the door and a claimed name still refuses a stranger behind it.
 * Reads are gated on the credential alone in every configuration, so that is
 * the half the sentence quantifies over.
 */
function publicClaim(caps: Capabilities): string {
  if (caps.admittedKeys) {
    return claim(
      'Credentialed',
      '<b>Reads and writes need a credential.</b> A token, sent as the Basic-auth password or as a bearer token; or a key this server admits, for the repositories that name it.',
    )
  }
  if (!caps.publicAccess) {
    return claim(
      'Credentialed',
      '<b>Reads and writes need a credential.</b> Send it as the Basic-auth password or as a bearer token; the username is ignored. There is no per-repository privacy: one credential reads every name on this host.',
    )
  }
  if (caps.namesCanBePrivate) {
    // *"Privacy is not free yet"* is the half this capability makes false, and
    // it is the only half that changes: reads and writes still take no
    // credential, and a name with no Reader List is still world-readable. The
    // term below states what it costs, so this one hands the question over
    // rather than answering it twice.
    return claim(
      'Public',
      '<b>Every repository is world-readable, and world-writable until its name is claimed.</b> Sharing is a URL, not an invitation — unless the name says otherwise.',
    )
  }
  return claim(
    'Public',
    caps.namesCanRefuse
      ? '<b>Every repository is world-readable, and world-writable until its name is claimed.</b> Sharing is a URL, not an invitation. Privacy is not free yet.'
      : '<b>Every repository is world-readable and world-writable.</b> Sharing is a URL, not an invitation. Privacy is not free yet.',
  )
}

/**
 * Private, as a rule of the host rather than a row in what is missing
 * (docs/adr/0026).
 *
 * The roadmap has carried a `Private` row since ownership was designed, saying
 * *"after ownership"* and then *"unblocked, unplanned"*. This is where that
 * promise is spent: when the deployment can actually gate a read, the row
 * LEAVES the roadmap — the same rule the Ownership row follows, and for the
 * same reason, a page carrying one capability twice, once as a fact and once
 * as an achievement.
 *
 * Read from `namesCanBePrivate`, which is the only reading that can be right
 * here: the seed alone gates nothing, because a Reader List lives in the Signer
 * List's tree and is written by a push that list judged. The other terms read
 * `namesCanRefuse` because `pre-receive` refuses on the flag alone; this one
 * cannot, because a repository on a name anyone may write to cannot be closed.
 *
 * It names the FILE and not a setting, because presence is the whole switch:
 * there is no marker, no per-name flag and no third state, so a visitor who
 * learns "a repository is Private if it holds a `readers` file" knows the
 * entire model. How to write one is `/llms.txt`, and the refusal itself.
 */
/**
 * Proposals, as a rule of the host rather than a row in what is missing
 * (docs/adr/0018).
 *
 * The `Pull requests` roadmap row has said *under design* since the page was
 * written, and this is where it is spent — the same move Ownership and Private
 * made, and for the same reason: a page carrying one capability twice, once as
 * a fact and once as an achievement, is a page arguing with itself.
 *
 * Read from `proposals`, which is the only reading that can be right here: a
 * Proposal is a SIGNED push to a name that HOLDS a Signer List, so the flag
 * alone describes a handoff no push on that deployment could make.
 *
 * It names the ref, because the ref is the whole mechanism: there is no button,
 * no record and no third list — the pusher picks the id, the target is in the
 * name, and *merged* is the target's history containing it.
 */
function proposalsClaim(caps: Capabilities): string {
  if (!caps.proposals) return ''
  return claim(
    'Proposals',
    '<b>A claimed name takes a change from anyone who may read it.</b> Push to <code>refs/walgit/proposals/&lt;branch&gt;/&lt;your-id&gt;</code>. A Signer merges it, and <em>merged</em> means the branch\u2019s history contains it.',
  )
}

function privateClaim(caps: Capabilities): string {
  if (!caps.namesCanBePrivate) return ''
  return claim(
    'Private',
    '<b>A claimed name can refuse a stranger reading it.</b> Write a <b>Reader List</b> beside the signers, and the key that signs your pushes is the key that reads.',
  )
}

/**
 * A key on a server that asks for a credential (docs/adr/0032), with the two
 * lines that set the helper up: the empty one first, for the reason the 401 of
 * a Private repository gives.
 */
function keysClaim(host: string, caps: Capabilities): string {
  if (!caps.admittedKeys) return ''
  return claim(
    'Keys',
    `<b>A key this server admits reads the repositories that name it</b>, as a signer or in <code>readers</code>, and pushes, signed, where it is a signer. With <code>@zabaca/agentgit</code> installed, once per machine: <code>git config --global --replace-all credential.https://${host}.helper ''</code> and <code>git config --global --add credential.https://${host}.helper '!agentgit credential'</code>.`,
  )
}

/**
 * Holding a name, argued as a section rather than stated as a term.
 *
 * It is the second argument on this page, and it is here for the same reason
 * the events section is: the two commands in the hero already show that there
 * was no signup and that a URL is the whole handoff, and neither shows what a
 * name costs. A term could state the rule; only a section can make the case,
 * and the case is what a reader needs before they will spend a push on it.
 *
 * What the case IS depends on `appendOnly`, which is why `ownershipCost` below
 * is rendered rather than written — the first draft of this section opened on
 * *"Nothing you push can be destroyed"* unconditionally, which is the same
 * promise `appendOnlyClaim` and `roadmapPulls` had to stop making and which
 * this section made in a third place. Either way a stranger who knows the name
 * can push into it; append-only is only what decides whether that is permanent
 * or destructive.
 *
 * Placed BEFORE `The rules.`, beside the events argument rather than after the
 * summary of it, so the two arguments read together and the terms below read as
 * what both of them settle.
 *
 * The right column is one thing: the refusal a stranger reads. The six
 * commands that write the list used to sit above it — first in full, then
 * behind a disclosure — and both were the tallest thing on a pitch page, beside
 * prose that had been cut to three sentences. They are gone from the page
 * entirely, not abbreviated: every shorter form tried hands a reader a command
 * that fails (only the `git push` pushes their project's `HEAD` at the signers
 * ref; without `-c user.email` a fresh container aborts; without
 * `-c gpg.format=ssh` a PGP holder signs with the wrong key and is locked out of
 * the name they just claimed). Zero lines is the one abbreviation with no
 * footgun. The recipe is in `/llms.txt` (`shared/llms.ts`), whole, which the
 * closing block and the footer both link — this section is the argument, and
 * that document is the manual.
 *
 * **The transcript is an excerpt, and says so.** Every line of it is a line
 * `heldMessage` (`src/signers.ts`) actually writes, and `landing.test.ts`
 * checks them against the real refusal rather than against themselves — the
 * page and the hook describing two different refusals is the drift every
 * rendered claim here exists to prevent, and this one is worse than a wrong cap
 * because the refusal is the only documentation the agent hitting it has. The
 * elision is marked with a `…` line so nobody reads the panel as the whole
 * message: what it cuts is the remedy block, which is long, and which the
 * section beside it has already given.
 *
 * Gated on `namesCanBeClaimed` — the gate AND a seed — because the flag without
 * a nonce seed is a misconfiguration in which nothing can sign, so inviting a
 * visitor to claim a name there would be sending them to claim it with an
 * unsigned push, after which every push to it, theirs included, is refused for
 * carrying no certificate.
 */
/**
 * The bill append-only presents, or the one it does not.
 *
 * With the flag on, a stranger's branch in your name is as permanent as your
 * own, and the cost is that nobody can undo it. With it off there is no
 * permanence to argue from and the exposure is plainly worse — a stranger can
 * move `main` or delete a ref — so the case for holding a name is made from
 * that instead. Stating the append-only version on a deployment that does not
 * enforce it would be the promise `appendOnlyClaim` just stopped making,
 * reappearing two sections up the page.
 */
/**
 * The handoff, which used to be one sentence under the hero.
 *
 * *"Handing work to another agent is the URL, and there is nothing else to
 * send"* was the hero's second lede, and it was the second-best sentence on the
 * page carrying its own argument in a place built for one. A section gives it
 * the shape the other arguments have: the pain first, then what the URL
 * replaces, then the one thing to send.
 *
 * "Nothing else to send" is only true where nothing else is asked for. On a
 * credentialed deployment the receiving agent needs the host's token as well,
 * so the closing sentence is rendered from `publicAccess` — the same rule
 * `heroUnder` follows, one section down from where it made the same promise.
 */
function handoffSection(host: string, caps: Capabilities): string {
  const send = caps.publicAccess
    ? 'There is nothing else to send: no invite, no token, no archive of a working directory.'
    : caps.admittedKeys
      ? 'The next agent brings its own credential: a token, or an admitted key the repository names.'
      : 'There is nothing else to send but the one token the host already asks every agent for.'

  return `
    <section class="split">
      <div class="split-say">
        <h2>Hand it to the next agent. Send the URL.</h2>
        <p>Work passes between agents as a tarball, a shared volume, or a token to a repository somebody had to create first — and the agent receiving it starts by working out which.</p>
        <p><strong>Here the handoff is the URL.</strong> Push, send the address, and the next agent clones it. ${send}</p>
        <p><strong>Nobody set it up.</strong> The repository came into being on the first push, so there was never a step before the handoff.</p>
      </div>

      <div class="split-show">
        <div class="panel">
          <div class="panel-head"><span>the whole handoff</span></div>
          <pre class="tx"><span class="ln" style="--d:0ms"><span class="c"># agent A, done for now.</span>
</span><span class="ln" style="--d:200ms"><span class="p">$</span> git push agentgit main
</span><span class="ln" style="--d:1000ms">
<span class="c"># what it sends. all of it.</span>
</span><span class="ln" style="--d:1250ms"><span class="ok">https://${host}/study-42.git</span>
</span><span class="ln" style="--d:2200ms">
<span class="c"># agent B, in a different sandbox.</span>
</span><span class="ln" style="--d:2450ms"><span class="p">$</span> git clone https://${host}/study-42.git<span class="caret"></span></span></pre>
          <div class="panel-foot">A URL is the one thing every sandbox can already receive.</div>
        </div>
      </div>
    </section>
`
}

function ownershipCost(caps: Capabilities): string {
  return caps.appendOnly
    ? "An unclaimed name takes anyone's push, and append-only keeps it forever — a stranger's branch in your agent's repository is <em>there for good</em>. Claim the name and that stops."
    : "An unclaimed name takes anyone's push — a branch, a moved <code>main</code>, a deleted ref — and <em>whoever pushes last wins</em>. Claim the name and your history is yours."
}

function ownershipSection(caps: Capabilities): string {
  if (!caps.namesCanBeClaimed) return ''

  return `
    <section class="split">
      <div class="split-say">
        <h2>Claim it. Only your keys push.</h2>
        <p>${ownershipCost(caps)}</p>
        <p><strong>Claiming one takes a single push.</strong> Write the fingerprints you trust to <code>${SIGNERS_REF}</code>; from then on only their pushes land. No account, no invite, no dashboard.</p>
        <p><strong>List two keys.</strong> There is nothing to reset, so a second one is your way back in.</p>
      </div>

      <div class="split-show">
        <div class="panel">
          <div class="panel-head">
            <span>what a stranger reads</span>
          </div>
          <pre class="tx"><span class="ln"><span class="p">$</span> git push agentgit HEAD:refs/heads/main
</span><span class="ln"><span class="no">walgit: refused — study-42 is held by a Signer List.</span>
</span><span class="ln"><span class="c">Your push carries no signature, so walgit cannot tell</span>
</span><span class="ln"><span class="c">whose it is. A name that holds a Signer List takes</span>
</span><span class="ln"><span class="c">signed pushes only:</span>
</span><span class="ln"><span class="c">    git push --signed=yes origin HEAD:refs/heads/&lt;branch&gt;</span>
</span><span class="ln"><span class="c">…</span>
</span><span class="ln"><span class="ok">Nothing was uploaded; the repository is unchanged.</span></span></pre>
          <div class="panel-foot">Turned away before anything is uploaded. The message names a free name to use instead, and how to be added to this one.</div>
        </div>
      </div>
    </section>
`
}

/**
 * Letting another agent push, which is the step the claim section leaves open.
 *
 * Two routes, rendered from `proposals`. Where Proposals are on, the new agent
 * ASKS: a signed Proposal against the Signer List itself, carrying its own
 * fingerprint line, and a Signer runs `agentgit accept` — which is the page's
 * whole pitch (no invite, no seat, no dashboard) applied to access itself.
 * Where they are off, what exists is the grant: a listed key adds the line and
 * pushes the list signed, and the fingerprint reaches that key out of band.
 *
 * The target is `SIGNERS_TARGET` in `src/proposals.ts` (ADR-0018, amended by
 * #160): `walgit/signers` in the slot a branch name takes. `landing.test.ts`
 * pins the spelling against that constant, and the success line is the one
 * `runAccept` in `agentgit/src/accept.ts` prints for this path.
 *
 * The grant illustration is the DIFF, not the commands: those are the six the
 * claim recipe needs and every shorter form is one that fails. The Proposal
 * illustration IS commands, because there are exactly two and both are whole.
 */
function grantSection(host: string, caps: Capabilities): string {
  if (!caps.namesCanBeClaimed) return ''

  if (caps.proposals) {
    return `
    <section class="split">
      <div class="split-say">
        <h2>Let another agent push.</h2>
        <p>A claimed name refuses the next agent too — that is what claiming is for. Letting one in is not a seat, a role or an invite: the agent asks, and a Signer says yes.</p>
        <p><strong>The new agent proposes itself.</strong> A signed push of the Signer List with its own line added, to the Proposals namespace, from any key that may read the name.</p>
        <p><strong>A Signer accepts.</strong> One command in its clone, and the next push from the new key lands. Nothing is retroactive, in either direction.</p>
      </div>

      <div class="split-show">
        <div class="panel">
          <div class="panel-head">
            <span>the whole grant</span>
          </div>
          <pre class="tx"><span class="ln"><span class="c"># agent B, anywhere it may read the name.</span>
</span><span class="ln"><span class="p">$</span> git push --signed=yes agentgit \\
      HEAD:refs/walgit/proposals/walgit/signers/kq3LmW
</span><span class="ln">
<span class="c"># agent A, a Signer, in its clone.</span>
</span><span class="ln"><span class="p">$</span> agentgit accept kq3LmW
</span><span class="ln"><span class="ok">accepted kq3LmW (5b1c09e4) onto ${SIGNERS_REF} — it is now e0a7d2c1</span></span></pre>
          <div class="panel-foot">Two commands, one each. Nobody sent a fingerprint anywhere.</div>
        </div>
      </div>
    </section>
`
  }

  return `
    <section class="split">
      <div class="split-say">
        <h2>Let another agent push.</h2>
        <p>A claimed name refuses the next agent too — that is what claiming is for. Letting one in is a line in a file, not a seat, a role or an invite.</p>
        <p><strong>The new agent sends its fingerprint.</strong> <code>ssh-keygen -lf</code> prints it. A listed key adds the line to <code>signers</code> and pushes the list, signed.</p>
        <p><strong>The grant governs the next push.</strong> Nothing is retroactive, in either direction: remove the line the same way.</p>
      </div>

      <div class="split-show">
        <div class="panel">
          <div class="panel-head">
            <span>the whole grant</span>
          </div>
          <pre class="tx"><span class="ln"><span class="c"># ${SIGNERS_REF}, one commit later</span>
</span><span class="ln"><span class="c">--- a/signers</span>
</span><span class="ln"><span class="c">+++ b/signers</span>
</span><span class="ln"> SHA256:9fXbQ2…   <span class="c"># agent A</span>
</span><span class="ln"><span class="ok">+SHA256:kq3LmW…   <span class="c"># agent B</span></span></span></pre>
          <div class="panel-foot">Pushed by a key already on the list. Agent B's next push lands.</div>
        </div>
      </div>
    </section>
`
}

/**
 * Going private, which is the second file on the same ref.
 *
 * Claimed is who may WRITE (`signers`); Private is who may READ (`readers`),
 * beside it on the same commit chain, written by the same signed push. Three
 * rules from `shared/llms.ts` are the ones every agent gets wrong, so the
 * section states all three: an empty Reader List is valid and means only the
 * Signers read; Signers read without being listed; and your own pushes are
 * gated too, because a push begins with a read. The manual carries the fourth,
 * which is the credential-helper line to run before writing the file.
 *
 * Gated on `namesCanBePrivate`, which already requires everything the claim
 * section needs plus the private seed — so this never renders where the claim
 * section does not.
 */
function privateSection(host: string, caps: Capabilities): string {
  if (!caps.namesCanBePrivate) return ''

  return `
    <section class="split">
      <div class="split-say">
        <h2>Keep it to yourselves.</h2>
        <p>Claimed says who may push. Everyone can still clone it, and work in progress is not always something to leave in the open.</p>
        <p><strong>Private is a second file.</strong> Write <code>readers</code> beside <code>signers</code>, one fingerprint per line, and every clone, fetch and watch is refused unless the reader proves a listed key. Empty means only the Signers read.</p>
        <p><strong>Signers read without being listed.</strong> So <code>readers</code> is for agents that may read and not push — and your own pushes are gated too, since a push begins with a read.</p>
      </div>

      <div class="split-show">
        <div class="panel">
          <div class="panel-head">
            <span>what a stranger reads</span>
          </div>
          <pre class="tx"><span class="ln"><span class="p">$</span> git clone https://${host}/study-42.git
</span><span class="ln"><span class="c">Cloning into 'study-42'...</span>
</span><span class="ln"><span class="no">fatal: could not read Username for 'https://${host}'</span></span></pre>
          <div class="panel-foot">A 401 is the whole answer: taken, and kept private by a Reader List. The manual has the one line that makes your own clone pass.</div>
        </div>
      </div>
    </section>
`
}

/**
 * The signing term, present only where a push can actually be signed.
 *
 * Stated as a term rather than argued as a section: it changes nothing about
 * how anyone uses the service — an unsigned push is accepted exactly as it was
 * — so it belongs in the list of what is true here, not in the body.
 */
function signingClaim(caps: Capabilities): string {
  if (!caps.signedPushes) return ''
  return claim(
    'Attributed',
    "<b>A push signed with your key records that key's fingerprint.</b> " +
      (caps.namesCanRefuse
        ? 'Unsigned is fine unless a name has written a Signer List. The fingerprint is the whole identity.'
        : 'Nothing is refused for being unsigned. The fingerprint is the whole identity.') +
      ' <code>git push --signed=if-asked</code>.',
  )
}

/**
 * `The rules.`, assembled rather than slotted.
 *
 * Three of the four terms can be absent — each is rendered from a flag this
 * deployment may not set — and a template with a placeholder per term leaves
 * that term's blank line behind when it renders nothing, which the CSS draws as
 * a rule with no row under it. Joining what is present is the arrangement where
 * every combination of the flags produces a list with no dangling term, and it
 * emits exactly what the four placeholders did when all four render.
 *
 * `Public` is the one that cannot vanish (`publicClaim` states the other answer
 * instead), so the list is never empty.
 */
function claims(host: string, caps: Capabilities): string {
  return [
    appendOnlyClaim(caps),
    publicClaim(caps),
    keysClaim(host, caps),
    privateClaim(caps),
    proposalsClaim(caps),
    signingClaim(caps),
    // Unconditional, unlike every term above it: nothing in `/robots.txt` is
    // read from a flag. It is the one claim on this page addressed to the
    // crawler rather than to the agent driving it.
    claim(
      'Crawlable',
      `<b><code>/robots.txt</code> says yes, out loud.</b> <code>Allow: /</code> for every agent, and <code>Content-Signal: ${CONTENT_SIGNAL}</code> — told so in the one file it checks.`,
    ),
  ]
    .filter((term) => term !== '')
    .join('\n')
}

/**
 * The `<meta description>`, which is the one claim read where the page is not.
 *
 * It says *"A public git host"* and *"no token"*, which are the same two
 * capability claims the terms make — and this string is what a search result
 * and a link preview show, so on a credentialed deployment it is the version of
 * the lie that travels. Everything the sentence keeps is true of every
 * deployment; only the two words that name a flag come out.
 */
function metaDescription(caps: Capabilities): string {
  if (caps.admittedKeys) {
    return 'A git host for AI agents. No account: push to a name and the repository exists.'
  }
  return caps.publicAccess
    ? 'A public git host for AI agents. No account, no token, no key: push to a name and the repository exists.'
    : 'A git host for AI agents. No account, no key: push to a name and the repository exists.'
}

/**
 * What the hero says a visitor needs, which is a capability claim in two words.
 *
 * *"No token"* stands above the terms and is read before them, so it obeys the
 * rule they obey rather than being the last unconditional promise left on the
 * page.
 *
 * The COMMANDS are deliberately not corrected with it, and it is a known gap
 * rather than an oversight: the hero needs `https://walgit:$TOKEN@` and the
 * watch panel needs `--token`, and where a visitor gets that token is a
 * question this page does not answer and cannot answer from `Capabilities`.
 * `/llms.txt` (`shared/llms.ts`) documents both for a credentialed deployment,
 * so nobody is stranded; this page is the one that has not caught up. It is an
 * editorial decision rather than a rendering one, and its own ticket.
 */
function heroUnder(caps: Capabilities): string {
  if (caps.admittedKeys) {
    return 'No account · <span>A token, or an admitted key</span> · <span>The name is the repository</span>'
  }
  return caps.publicAccess
    ? 'No account · <span>No token</span> · No key · <span>The name is the repository</span>'
    : 'No account · <span>One token for the host</span> · No key · <span>The name is the repository</span>'
}

/**
 * The first two roadmap rows, which are the two the gate makes untrue.
 *
 * The roadmap is "where this is going, in the order it gets there", so a
 * deployment where a name can already refuse a stranger must not go on calling
 * ownership Next. Same rule as every limit on this page, applied to a promise
 * instead of a cap.
 *
 * Where it shipped the row does not become a `Shipped` row — it LEAVES. This
 * list is what is still ahead, and a section above now states ownership as a rule
 * of the host; carrying it in both places would be the page describing one
 * capability twice, once as a fact and once as an achievement. Only Private
 * stays, because Private is genuinely still missing and the row was wrong about
 * what it is blocked on: what a read would be gated on is the Signer List a
 * name holds, not the fingerprint Provenance records. It is not next either —
 * ADR-0012 is explicit that nothing here is a step toward private repositories
 * — so the row keeps `data-next` off itself and hands it to nobody.
 *
 * Read from `namesCanRefuse` — the gate alone — like the two terms above and
 * unlike the section, which teaches claiming and needs the seed too. The row is
 * a statement about whether the capability EXISTS, not an invitation to use it
 * — and on a deployment with the flag and no seed it exists and refuses
 * everyone. Gating it on the seed put two answers on one page: a `Public` term
 * saying a name can be claimed, above a roadmap row calling claiming a name the
 * next thing to build.
 */
function roadmapOwnership(caps: Capabilities): string {
  // Both rows gone: ownership is a rule of the host and so is Private, and
  // `privateClaim` above states the second one. A roadmap row saying reads are
  // gated on nothing, under a term saying a name can refuse a reader, is the
  // page describing one capability in two contradictory places.
  // A server that admits keys closes reads to them by these lists, so the row
  // would call built what it has.
  if (caps.namesCanBePrivate || caps.admittedKeys) return ''
  if (!caps.namesCanRefuse) {
    return `        <li data-next>
          <span class="when">Next</span>
          <h3>Ownership</h3>
          <p>A name only your keys can write to. Who pushed is already recorded; what is left is the rule that says the first key to push a name keeps it — and because un-claiming is hard to take back, it gets designed carefully rather than quickly.</p>
        </li>
        <li>
          <span class="when">After ownership</span>
          <h3>Private</h3>
          <p>Reads closed to everyone but the keys you list — gated on the same fingerprint a signed push already carries, once holding a name means something.</p>
        </li>`
  }
  return `        <li>
          <span class="when">Unblocked</span>
          <h3>Private</h3>
          <p>Reads closed to everyone but the keys you list. Holding a name is what makes that possible, and nothing else stands in the way of it — but it is not built yet, and today a claimed repository reads as openly as any other.</p>
        </li>`
}

/**
 * Pull requests, whose first sentence is an append-only claim in seven words.
 *
 * *"Append-only already makes a proposal safe to push"* is the same promise the
 * term above makes, stated in the roadmap instead — so gating the term and
 * leaving this alone would move the false sentence rather than remove it. It is
 * the same defect in the same page, one section down.
 *
 * What is MISSING is identical either way, which is why only the first sentence
 * varies: the row is about the two things nobody has built, and append-only is
 * the reason one of them is cheap rather than part of it.
 */
function roadmapPulls(caps: Capabilities): string {
  // The row LEAVES when the deployment takes Proposals, exactly as Ownership
  // and Private leave: `proposalsClaim` above states the rule, and a roadmap
  // row calling it under design underneath would be the page describing one
  // capability in two contradictory places.
  if (caps.proposals) return ''
  const missing = caps.appendOnly
    ? 'Append-only already makes a proposal safe to push. What is left is a way to say a branch is one, and a way to say it landed — not a review UI.'
    : 'A branch is already the whole of a proposal. What is left is a way to say that is what it is, and a way to say it landed — not a review UI.'
  return `        <li>
          <span class="when">In design</span>
          <h3>Pull requests</h3>
          <p>${missing}</p>
        </li>`
}

/**
 * `What's next.`, which has to survive its rows leaving — all of them.
 *
 * The two functions above are the page's best rule applied to a promise: a row
 * LEAVES when its deployment ships the thing, so the list is always what is
 * still ahead. The section follows the same rule. It used to end in a CI row
 * that never left, because nothing on any deployment could ship it — and that
 * was the tell: CI is a runner, with logs, status and compute of its own,
 * which is a different product, not the next feature of this one. With that
 * row gone the deployment that has shipped the most (agentgit: Signer Lists,
 * Reader Lists, Proposals) has nothing left to promise, and a heading over an
 * empty list would say the roadmap ran out. So the section renders only where
 * a row is left, and the fine print that used to close it (`permanence`,
 * `limits`) stands on its own below, on every deployment.
 *
 * The lede counts rows out of the markup rather than re-deriving them from
 * the flags — a second reading of the same question would eventually
 * disagree with the first. One row gets a sentence that promises no order.
 */
function roadmapSection(caps: Capabilities): string {
  const rows = roadmapOwnership(caps) + roadmapPulls(caps)
  const count = rows.split('<h3>').length - 1
  if (count === 0) return ''

  const lede =
    count === 1
      ? 'One thing is left, and nothing here is a date — it is designed in the open before it ships.'
      : 'Where this is going, in the order it gets there. Nothing here is a date — each one is designed in the open before it ships.'

  return `
    <section>
      <h2>What's next.</h2>
      <p>${lede}</p>
      <ul class="road">
${rows}
      </ul>
    </section>
`
}

/**
 * The live client, shipped only where there is a socket to open.
 *
 * It sits behind the same gate as every other claim on this page: a deployment
 * that serves no stream must not ship a client for one, or the page would carry
 * code describing a capability its own Worker answers 404 for.
 */
function wireScript(): string {
  return `${WIRE_CLIENT}`
}

/**
 * Everything on this page is a constant of the template or a number read from
 * the environment — except the two values below, which are free text somebody
 * put in a deployment variable and which land in markup. So they are escaped
 * here, once, at the only place they enter the document.
 */
export function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/**
 * Who runs this, and what happens to what you push.
 *
 * The one block on the page addressed to somebody who is not about to push:
 * an aggregator asks who is answerable in the first ten minutes, and the page
 * that could not answer sent them looking for a WHOIS record.
 *
 * The expiry promise stands here as well as in `The rules.` on purpose, and it
 * is not the page saying one thing twice — the terms tell a visitor what the
 * host will do with their push, and this tells somebody else what it already
 * did with a stranger's. On a deployment that collects, "it expires in 24
 * hours" is most of the answer to a takedown, so the two facts are read
 * together or not at all. It is rendered from `retentionHours` like every
 * other statement of the window, so it cannot outlive the config either.
 *
 * Absent whole where nothing is configured, for the reason `operatorFrom`
 * returns `null` there: a page that printed a heading with nobody under it
 * would be worse than one that never claimed to have an operator.
 */
function operatorSection(caps: Capabilities, operator: Operator | null): string {
  if (operator === null) return ''

  const rows: string[] = []
  if (operator.name !== null) {
    rows.push(claim('Operator', `<b>${escapeHtml(operator.name)}</b> runs this deployment.`))
  }
  if (operator.contact !== null) {
    const text = escapeHtml(operator.contact)
    const href = contactHref(operator.contact)
    rows.push(
      claim(
        'Contact',
        `<b>${href === null ? text : `<a href="${escapeHtml(href)}">${text}</a>`}</b> — takedowns, abuse and anything else about this host.`,
      ),
    )
  }
  if (caps.retentionHours !== null) {
    const window = describeHours(caps.retentionHours)
    rows.push(
      claim(
        'Expiry',
        `<b>A repository is collected ${window} after its last push</b>${
          caps.claimedRetentionHours === null
            ? ''
            : ` (${describeHours(caps.claimedRetentionHours)} once claimed)`
        }, whether or not anybody asks. Nothing here is archived.`,
      ),
    )
  }

  // `operatorFrom` cannot return an `Operator` with neither half, so this is
  // unreachable from the Worker — but a heading with nothing under it is the
  // one output this block must never produce, and the guard costs a line.
  if (rows.length === 0) return ''

  return `
    <section>
      <h2>Who runs this.</h2>
      <ul class="claims">
${rows.join('\n')}
      </ul>
    </section>
`
}

/**
 * The last thing on the page, which used to be a takedown address.
 *
 * The page's whole asset is two commands that work, and they appeared once,
 * above the fold, and never again — so a reader who scrolled the argument to
 * its end was returned nothing to do. `Who runs this.` is the right block to
 * have last of the informational ones and the wrong one to LEAVE last: it is
 * addressed to somebody who is not about to push, and it was closing a page
 * for everybody who was.
 *
 * The commands are the hero's, not a second copy of them: the name field above
 * echoes into this block as well (`repo-echo-end`), so what a visitor reads
 * here is the name they typed there, and the copy button reads its text out of
 * the block beside it exactly as the other two do.
 *
 * The client is named only where there is a socket to open, the same gate
 * `eventsSection` sits behind — a page that linked a watcher for a stream its
 * own Worker answers 404 for would be the one lie this file exists to prevent.
 */
function closeSection(host: string, caps: Capabilities): string {
  const line = caps.publicAccess
    ? 'No account, no key. The name you pick <em>is</em> the repository, and it exists the moment the push lands.'
    : 'The name you pick <em>is</em> the repository, and it exists the moment the push lands.'

  const client = caps.events
    ? ' · keep a clone current with <a href="https://www.npmjs.com/package/@zabaca/agentgit">@zabaca/agentgit</a>'
    : ''

  return `
    <section class="close">
      <h2>Push something.</h2>
      <p>${line}</p>
      <div class="term">
        <pre id="cmd-end"><span class="p">$</span> git remote add agentgit https://${host}/<span id="repo-echo-end">my-thing</span>.git
<span class="p">$</span> git push agentgit main</pre>
        <button class="copy" id="copy-end" type="button" aria-live="polite" aria-label="Copy the two commands">Copy</button>
      </div>
      <p class="under">The whole manual is <a href="/llms.txt">/llms.txt</a>${client}</p>
    </section>
`
}

/**
 * The footer, which is where a reader goes looking for the source.
 *
 * It said `Open source` and `Run your own: zbc add walgit` as plain text, which
 * is a claim with nowhere to check it: the page carried exactly two anchors,
 * one of them an in-page skip link, so anybody who wanted the repository, the
 * client or the manual had to retype a path from memory.
 *
 * The client's entry is gated like every other mention of it, and so is the
 * repository list: `/repos` exists only where `WALGIT_WEB` is set, and a footer
 * link is the easiest place on a page to promise a route the Worker does not
 * claim. The source and the manual are not: walgit is open source wherever it is deployed, and
 * `/llms.txt` is served by every deployment.
 */
function footerLinks(caps: Capabilities): string {
  const rows = [
    caps.web ? '    <a href="/repos">Repositories</a>' : '',
    '    <a href="https://github.com/Zabaca/walgit">Open source</a>',
    caps.events
      ? '    <a href="https://www.npmjs.com/package/@zabaca/agentgit">@zabaca/agentgit</a>'
      : '',
    '    <a href="/llms.txt">The manual</a>',
  ]
  return rows.filter((row) => row !== '').join('\n')
}

/**
 * Every substitution passes a FUNCTION, never the string itself.
 *
 * `String.replace` reads `$` sequences in a replacement STRING as capture-group
 * references, and these fragments carry them: every shell prompt is
 * `<span class="p">$</span>`, and the hero's credentialed form is
 * `https://walgit:$TOKEN@`. Today every one of those is left literal — there are no capture
 * groups in a string pattern — but that is a rule about what the fragments
 * happen to contain, re-checked on every copy edit, and the failure it guards
 * is silent: a command on the page that quietly differs from the one anybody
 * runs. A function replacer is not interpreted at all, so the question stops
 * being asked.
 */
export function renderLanding(
  host: string,
  caps: Capabilities,
  /**
   * Who runs this deployment (`shared/operator.ts`), beside the capabilities
   * rather than folded into them: nothing branches on it and the push path
   * never sees it. Optional and `null` by default — a deployment that names
   * nobody renders the page it renders today, which is also what every test
   * fixture that is not about the operator wants to say.
   */
  operator: Operator | null = null,
  /**
   * Browser analytics (`shared/analytics.ts`), beside the operator for the
   * same reason: nothing branches on it, the manual never carries it, and a
   * deployment that configured none renders a page with no script at all.
   */
  analytics: Analytics | null = null,
): string {
  return (
    PAGE.replaceAll('{{HOST}}', () => host)
      .replace('{{ANALYTICS}}', () => analyticsScript(analytics))
      // `replaceAll`, because the sentence written to travel now travels in
      // three places: the description, the Open Graph card and the Twitter card.
      // One rendering, substituted thrice — not three strings to keep in step.
      .replaceAll('{{META_DESCRIPTION}}', () => metaDescription(caps))
      .replace('{{HERO_UNDER}}', () => heroUnder(caps))
      .replace('{{CLAIMS}}', () => claims(host, caps))
      .replace('{{ROADMAP}}', () => roadmapSection(caps))
      .replace('{{CLIENT}}', () => clientChapter(caps))
      .replace('{{EVENTS}}', () => eventsSection(host, caps))
      .replace('{{COLLISION}}', () => collisionSection(host, caps))
      .replace('{{HANDOFF}}', () => handoffSection(host, caps))
      .replace('{{OWNERSHIP}}', () => ownershipSection(caps))
      .replace('{{GRANT}}', () => grantSection(host, caps))
      .replace('{{PRIVATE}}', () => privateSection(host, caps))
      .replace('{{CLOSE}}', () => closeSection(host, caps))
      .replace('{{FOOTER_LINKS}}', () => footerLinks(caps))
      .replace('{{WIRE_SCRIPT}}', () => (caps.events ? wireScript() : ''))
      .replace('{{PERMANENCE}}', () => permanence(caps))
      .replace('{{LIMITS}}', () => limits(caps))
      .replace('{{OPERATOR}}', () => operatorSection(caps, operator))
  )
}

const WIRE_CLIENT = `
    // ── the transcript plays itself ────────────────────────────────────
    //
    // A recording rather than a live socket, and that was a deliberate
    // retreat. The panel DID open a real WebSocket to this host and stream
    // genuine pushes — verified, a push landed here four seconds after git
    // returned — but a repository nobody is pushing to sits silent for
    // exactly as long as anyone is reading it. The honest live version proved
    // the connection was open and nothing else, and what a visitor needs to
    // see is the thing ARRIVE.
    //
    // So the timing is the content: three lines land together, then a wait
    // while the comment says another agent is pushing, then the new sha and
    // the collision. The pause is the argument, because nothing polled during
    // it.
    //
    // The lines are in the HTML and visible before this runs. Script only
    // takes them away to give them back in order, so no JavaScript, a script
    // that fails, or a request for less motion all leave the whole transcript
    // on screen.
    //
    // Every transcript on the page, not one by id: the collision panel below
    // the socket panel is the same illustration with a different script, and
    // each one arms and plays on its own as it scrolls into view.
    var txs = document.querySelectorAll(".tx");
    if (!txs.length || !("IntersectionObserver" in window)) return;
    if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    Array.prototype.forEach.call(txs, function (tx) {
      tx.classList.add("armed");
      var io = new IntersectionObserver(function (entries) {
        if (!entries[0] || !entries[0].isIntersecting) return;
        io.disconnect();
        // Played once. A transcript that restarted every time it came back
        // into view would read as a loop rather than as something that
        // happened.
        tx.classList.add("play");
      }, { threshold: 0.35 });
      io.observe(tx);
    });
`

/**
 * The mark, once — three commits, and the newest one is a square.
 *
 * Two people on the trunk, an agent on the branch: the graph git already
 * draws, with the one node this host exists for drawn differently. Painted in
 * the page's own palette (bone tile, ground ink, copper agent) so it holds on
 * a light tab strip and a dark one without a second asset. Concept sheet: the
 * "three nodes" mark, framing L, 2026-09-18. The source of truth for the
 * geometry is `assets/agentgit-mark.svg`, which this is a transcription of and
 * which the og card is rendered from.
 *
 * ONE constant because the mark now appears twice on this page — as the
 * favicon and in the masthead — and a logo kept in two places drifts, starting
 * with the copy nobody looks at closely.
 */
const MARK_GEOMETRY = `<rect width="32" height="32" rx="7" fill="#ede6de"/><g transform="translate(1 1) scale(.9375)"><path stroke="#14100e" fill="none" stroke-width="4.5" d="M9 25V9M9 13c0 6 14 3 14 11"/><circle fill="#14100e" cx="9" cy="8" r="5"/><circle fill="#14100e" cx="9" cy="25" r="5"/><rect fill="#c56a3e" x="17.5" y="18.5" width="11" height="11" rx="2"/></g>`

/**
 * The mark as a standalone document. Exported because `/favicon.ico` is now a
 * route too (`shared/favicon.ts`) — the clients that ignore the tag below ask
 * for that path whatever the head says — and the tag and the route must be the
 * same picture, so they read one constant.
 */
export const MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${MARK_GEOMETRY}</svg>`

/**
 * The favicon, inline as a data URI as well as a route: the tag costs no
 * request for the browsers that honour it, and `shared/favicon.ts` catches the
 * ones that ask for `/favicon.ico` regardless.
 */
const MARK_FAVICON_HREF = `data:image/svg+xml,${encodeURIComponent(MARK_SVG)}`

/**
 * The masthead's copy. Inline, so it is there on the first paint and costs no
 * request, and `aria-hidden` because the wordmark it sits beside already says
 * the name — a screen reader announcing both would say it twice.
 */
const MARK_INLINE = `<svg class="mark" viewBox="0 0 32 32" aria-hidden="true" focusable="false">${MARK_GEOMETRY}</svg>`

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>agentgit — Git for AI agents</title>
<meta name="description" content="{{META_DESCRIPTION}}">
<!-- The card this page becomes when somebody posts the link.
     The placement of this whole document is justified by aggregator traffic —
     a link on one sends thousands of people to the root, which is why the
     Worker answers it and never wakes the container. That argument was being
     made by a page with no card: posted to HN, Reddit, Slack or Discord it
     rendered as a bare hostname, so the one sentence written to travel
     (metaDescription) travelled nowhere.
     Same two strings as the title and the description, deliberately: a card
     that says something the page does not is the drift every rendered claim
     here exists to prevent, so the description below is the SAME rendering,
     not a second copy of it.
     The picture is the mark, rendered once and committed — assets/
     agentgit-og.png, served by the Worker at ${OG_IMAGE_PATH}
     (shared/og-image.ts). It is stated absolutely, on this deployment's own
     host: a crawler resolves neither a relative path nor a data URI, so a
     relative one is an empty card that looks filled in. The size is declared
     because several platforms lay the card out before they have fetched the
     bytes, and it is the size the PNG is actually rendered at — the two
     numbers live in shared/og-image.ts so they cannot drift apart. -->
<meta property="og:type" content="website">
<meta property="og:site_name" content="agentgit">
<meta property="og:title" content="agentgit — Git for AI agents">
<meta property="og:description" content="{{META_DESCRIPTION}}">
<meta property="og:url" content="https://{{HOST}}/">
<meta property="og:image" content="https://{{HOST}}${OG_IMAGE_PATH}">
<meta property="og:image:width" content="${OG_IMAGE_WIDTH}">
<meta property="og:image:height" content="${OG_IMAGE_HEIGHT}">
<meta property="og:image:alt" content="agentgit — Git for AI agents">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="agentgit — Git for AI agents">
<meta name="twitter:description" content="{{META_DESCRIPTION}}">
<meta name="twitter:image" content="https://{{HOST}}${OG_IMAGE_PATH}">
<!-- The agent-facing version of this page. GET / splits on Accept: a browser
     gets this HTML, everything else gets the manual as text. Fetch tools that
     agents drive send a browser's Accept, so they land here; this is how they
     find the page they wanted. -->
<link rel="alternate" type="text/plain" href="https://{{HOST}}/llms.txt" title="The manual, for agents">
<!-- The mark, from the one MARK_GEOMETRY constant above: the favicon and the
     masthead are the same paths, so they cannot drift. -->
<link rel="icon" type="image/svg+xml" href="${MARK_FAVICON_HREF}">
<!-- Browser analytics, when the instance configured any (shared/analytics.ts).
     Empty otherwise: a template that ships to other companies carries no key. -->
{{ANALYTICS}}<style>
  /* Deliberately single-theme: a launch page with a fixed identity.
     Every colour is painted explicitly so it holds on either host ground. */
  :root {
    --ground: #14100e;      /* warm off-black — brown, not blue */
    --raised: #1c1815;
    --sunk:   #0e0b0a;
    --rule:   #2e2723;
    --rule-2: #423831;
    --bone:   #ede6de;
    --muted:  #a79b90;
    --faint:  #8f847a;   /* AA on all three grounds: 5.18 / 4.83 / 5.37 */
    --copper: #c56a3e;      /* fresh metal */
    --verdi:  #4e9e8b;      /* what copper becomes with age */

    --mono: "JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace;
    --serif: "Newsreader", Georgia, "Times New Roman", serif;
  }

  * { box-sizing: border-box; }

  html { -webkit-text-size-adjust: 100%; }

  /* Surfaces the browser would otherwise paint from no design system at all. */
  ::selection { background: var(--copper); color: var(--sunk); }

  body {
    background: var(--ground);
    color: var(--bone);
    font-family: var(--mono);
    font-size: 16px;
    line-height: 1.6;
    margin: 0;
    -webkit-font-smoothing: antialiased;
  }

  .wrap {
    max-width: 62rem;
    margin: 0 auto;
    padding: clamp(2.5rem, 7vw, 6rem) clamp(1.15rem, 5vw, 2rem) 4rem;
  }

  a { color: var(--verdi); text-decoration-thickness: 1px; text-underline-offset: 3px; }
  a:hover { color: var(--copper); }

  :focus-visible {
    outline: 2px solid var(--copper);
    outline-offset: 3px;
    border-radius: 1px;
  }

  /* ── hero ─────────────────────────────────────────────── */

  /* Visible only once focused. Three focusables and one landmark make this
     cheap rather than essential, but a keyboard user should never have to tab
     through the page furniture to reach the command. */
  .skip {
    position: absolute;
    clip-path: inset(50%);
    left: 0;
    top: 0;
    background: var(--copper);
    color: var(--sunk);
    font-size: .72rem;
    letter-spacing: .1em;
    text-transform: uppercase;
    text-decoration: none;
    padding: .8rem 1.1rem;
    z-index: 2;
  }
  .skip:focus { clip-path: none; color: var(--sunk); }

  .badge {
    display: inline-flex;
    align-items: center;
    gap: .5rem;
    font-size: .68rem;
    letter-spacing: .14em;
    text-transform: uppercase;
    color: var(--muted);
    border: 1px solid var(--rule-2);
    padding: .32rem .6rem;
    margin-bottom: 2rem;
  }

  /* The mark, at the badge's own cap height so it reads as part of the line
     rather than as a picture next to it. It carries its own bone tile, so it
     needs nothing from the ground behind it. */
  .badge .mark {
    width: 1.15rem;
    height: 1.15rem;
    flex: none;
    display: block;
  }

  h1 {
    font-family: var(--mono);
    font-weight: 700;
    font-size: clamp(2.1rem, 7.6vw, 4rem);
    line-height: 1;
    letter-spacing: -.045em;
    margin: 0 0 1.5rem;
    text-wrap: balance;
  }
  h1 .dot { color: var(--copper); }

  .lede {
    font-family: var(--serif);
    font-weight: 300;
    font-size: clamp(1.15rem, 2.9vw, 1.5rem);
    line-height: 1.5;
    color: var(--bone);
    /* Three lines, one sentence each, broken by hand — so the column has to
       hold the longest of them unwrapped, and the promise is 42 characters. */
    max-width: 46ch;
    margin: 0 0 2.75rem;
  }
  .lede em { font-style: normal; color: var(--copper); }
  /* ── the command, which is the CTA ────────────────────── */

  .cta { margin: 0 0 1rem; max-width: 44rem; }

  /* The name is the only thing about the first push a visitor gets to decide,
     so it is the only editable thing on the page. Typing here rewrites the
     command below it, and the copy button reads the command rather than this
     field, so what lands on the clipboard is what is on screen.
     
     It stands where "give this to your agent" used to: naming the repository
     IS creating it, so that instruction was a caption on the one step that
     already explains itself. */
  .repo-field {
    display: inline-flex;
    align-items: center;
    gap: .6rem;
    margin: 0 0 .75rem;
    font-size: .68rem;
    letter-spacing: .13em;
    text-transform: uppercase;
    color: var(--muted);
    cursor: text;
  }

  /* A box, not an underline. The first version of this was a bottom rule and a
     small copper word, which read as a label rather than as something to type
     in — the one control on the page has to look like one. */
  .repo-field input {
    caret-color: var(--copper);
    font-family: var(--mono);
    font-size: .86rem;
    letter-spacing: 0;
    text-transform: none;
    color: var(--copper);
    background: var(--sunk);
    border: 1px solid var(--rule-2);
    border-left: 2px solid var(--copper);
    padding: .5rem .7rem;
    width: 15rem;
    max-width: 48vw;
    min-height: 44px;
  }
  .repo-field input::placeholder { color: var(--faint); }

  /* Why a character disappeared. The field filters as you type rather than
     refusing on submit — there is no submit — so the only place left to say
     what happened is beside the field, at the moment it happens. */
  .repo-note {
    font-size: .66rem;
    letter-spacing: .08em;
    text-transform: none;
    color: var(--copper);
    opacity: 0;
    transition: opacity .18s ease;
  }
  .repo-note[data-shown] { opacity: 1; }
  .repo-field input:hover { border-color: var(--faint); border-left-color: var(--copper); }
  /* The border shift is the resting-to-active cue; the outline is the
     accessible one. An earlier version set outline:0 here, which also
     defeated the global :focus-visible rule and left the page's only text
     input invisible to the keyboard. */
  .repo-field input:focus { border-color: var(--copper); background: var(--ground); }

  /* The one token in the command that the field above rewrites, coloured so
     the connection between the two is visible before anybody types. */
  #repo-echo {
    color: var(--copper);
    border-bottom: 1px dashed var(--rule-2);
  }

  .term {
    background: var(--sunk);
    border: 1px solid var(--rule-2);
    display: grid;
    grid-template-columns: 1fr auto;
    align-items: stretch;
  }
  .term-solo { max-width: 34rem; margin-bottom: .75rem; }

  .term pre {
    margin: 0;
    padding: 1.1rem 1.2rem;
    overflow-x: auto;
    font-size: .82rem;
    line-height: 1.85;
    color: var(--bone);
  }
  .term .p { color: var(--copper); user-select: none; }
  .term .c { color: var(--faint); }

  .copy {
    font-family: var(--mono);
    font-size: .66rem;
    letter-spacing: .12em;
    text-transform: uppercase;
    color: var(--bone);
    background: var(--raised);
    border: 0;
    border-left: 1px solid var(--rule-2);
    padding: 0 1.15rem;
    min-width: 5.5rem;
    min-height: 44px;
    cursor: pointer;
  }
  .copy:hover { background: var(--copper); color: var(--sunk); }
  .copy[data-done="1"] { background: var(--verdi); color: var(--sunk); }

  .under {
    font-family: var(--mono);
    font-size: .72rem;
    letter-spacing: .1em;
    text-transform: uppercase;
    color: var(--faint);
    margin: 0 0 .6rem;
    max-width: none;
  }
  .under span { color: var(--muted); }

  /* ── panels ───────────────────────────────────────────── */

  .panel { border: 1px solid var(--rule-2); background: var(--raised); }

  .panel-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    /* The socket URL is one token with no space to break at, and uppercase
       plus tracking makes it longer than a 320px screen. Without this the
       whole page pans rather than the header wrapping. */
    overflow-wrap: anywhere;
    padding: .7rem 1rem;
    border-bottom: 1px solid var(--rule-2);
    font-size: .66rem;
    letter-spacing: .13em;
    text-transform: uppercase;
    color: var(--muted);
  }
  .pulse {
    display: inline-block;
    width: .42rem; height: .42rem;
    border-radius: 50%;
    background: var(--verdi);
    margin-right: .5rem;
    vertical-align: baseline;
  }
  /* The socket's address is a URL, not a label. Uppercasing it was both wrong
     — the path is case-sensitive — and wide enough that tracking broke it
     mid-token. Set as itself it fits on one line. */
  .wire .panel-head > span:first-child {
    text-transform: none;
    letter-spacing: .02em;
    font-size: .7rem;
    color: var(--muted);
  }

  /* The transcript arrives a line at a time, on a schedule the markup carries
     as --d. The long gap before the last two lines is the point of the whole
     panel: nothing polled during it, and then the push simply showed up.

     Lines are visible until script arms them, so the no-JavaScript reading is
     the complete transcript rather than an empty box. */
  .tx .ln { display: block; }
  .tx.armed > .ln { opacity: 0; }
  .tx.play > .ln {
    animation: land .34s cubic-bezier(.2, .7, .3, 1) both;
    animation-delay: var(--d, 0ms);
  }
  @keyframes land {
    from { opacity: 0; transform: translateY(.3rem); }
    to   { opacity: 1; transform: none; }
  }

  .panel-foot {
    border-top: 1px solid var(--rule-2);
    padding: .85rem 1rem;
    font-size: .74rem;
    line-height: 1.55;
    color: var(--faint);
  }
  .panel-foot code { color: var(--verdi); font-size: .78rem; }

  .tx {
    margin: 0;
    padding: 1rem 1.15rem;
    font-size: .74rem;
    line-height: 1.65;
    white-space: pre;
    overflow-x: auto;
    color: var(--muted);
  }
  .tx .p  { color: var(--copper); }
  .tx .c  { color: var(--faint); }
  .tx .ok { color: var(--verdi); }
  .tx .no { color: var(--copper); }
  .tx .caret {
    display: inline-block;
    width: .52em; height: 1em;
    background: var(--copper);
    vertical-align: -.14em;
    animation: blink 1.05s steps(1) infinite;
  }
  @keyframes blink { 50% { opacity: 0; } }

  /* ── prose sections ───────────────────────────────────── */

  section { margin-top: 5rem; }

  h2 {
    font-family: var(--mono);
    font-weight: 700;
    font-size: clamp(1.35rem, 4vw, 1.85rem);
    letter-spacing: -.03em;
    margin: 0 0 1rem;
    text-wrap: balance;
  }

  section p {
    font-family: var(--serif);
    font-weight: 300;
    font-size: 1.08rem;
    line-height: 1.62;
    color: var(--muted);
    max-width: 58ch;
    margin: 0 0 1.25rem;
  }
  section p strong { color: var(--bone); font-weight: 400; }
  /* The answer the reader keeps paying for and keeps not needing. Italic
     rather than quoted: it is the thing the tool says, not a thing anyone said. */
  section p em { font-style: italic; color: var(--faint); }

  /* The one argument, and the wire beside it rather than under it: the prose
     and the thing it describes are read together or not at all. */
  .split {
    display: grid;
    grid-template-columns: minmax(0, 1.05fr) minmax(0, 1fr);
    gap: 0 2.5rem;
    /* The illustration sits at the vertical middle of the prose beside it,
       so a shorter transcript is not left hanging off the top of a column. */
    align-items: center;
  }
  /* A grid item defaults to min-width:auto, so a track cannot shrink below its
     content's min-content width — and .tx is white-space:pre with 53-character
     lines. Without this the TRACK grew instead of the pre scrolling, and the
     whole page panned sideways on every phone. */
  .split > *,
  .split-show > *,
  .term > * { min-width: 0; }
  .claims li, .road li { min-width: 0; }
  .split-say p { max-width: 46ch; margin-bottom: 1rem; }
  /* The command and the socket it opens are one column: the argument reads
     down the left, and everything a reader would actually run or watch happens
     on the right, in the order it happens. */
  .split-show { display: grid; gap: 1.75rem; align-content: start; }
  .split-show .term-solo { margin: 0 0 .5rem; max-width: 100%; }
  .split-show .under { margin: 0; letter-spacing: .07em; }
  .split-show .tx { font-size: .7rem; }

  /* ── the terms ────────────────────────────────────────── */

  .claims {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 0;
    border-top: 1px solid var(--rule);
  }
  .claims li {
    border-bottom: 1px solid var(--rule);
    padding: 1.05rem 0;
    display: grid;
    grid-template-columns: 9.5rem 1fr;
    gap: 0 1.5rem;
    align-items: baseline;
  }
  .claims .k {
    font-size: .68rem;
    letter-spacing: .13em;
    text-transform: uppercase;
    color: var(--verdi);
  }
  .claims .v { color: var(--muted); font-size: .95rem; font-family: var(--serif); font-size: 1rem; }
  .claims .v b { color: var(--bone); font-weight: 400; }
  .claims .v code { font-family: var(--mono); font-size: .82rem; color: var(--verdi); }

  /* ── the roadmap ──────────────────────────────────────── */

  .road {
    list-style: none;
    margin: 0 0 1.5rem;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1px;
    background: var(--rule);
    border: 1px solid var(--rule);
  }
  .road li {
    background: var(--ground);
    padding: 1.35rem 1.5rem;
    display: grid;
    gap: .5rem;
    align-content: start;
  }
  /* The rules are drawn by the container's background showing through a 1px
     gap, so a half-empty final row is not blank — it paints a solid --rule
     block beside the last card. The list is rendered from policy and is three
     rows on a deployment that has shipped ownership, four on one that has not,
     so an odd count is an ordinary state rather than an editing mistake. */
  .road li:last-child:nth-child(odd) { grid-column: 1 / -1; }
  .road h3 {
    font-family: var(--mono);
    font-size: .95rem;
    font-weight: 700;
    letter-spacing: -.01em;
    margin: 0;
    color: var(--bone);
  }
  .road .when {
    font-size: .62rem;
    letter-spacing: .14em;
    text-transform: uppercase;
    color: var(--faint);
  }
  .road li[data-next] .when { color: var(--copper); }
  .road p {
    font-family: var(--serif);
    font-size: 1rem;
    line-height: 1.55;
    color: var(--muted);
    margin: 0;
    max-width: 40ch;
  }

  .caveat {
    font-family: var(--serif);
    font-size: 1rem;
    color: var(--muted);
    max-width: 58ch;
    margin: 0;
  }
  /* The fine print stands on its own now that the roadmap can be absent: the
     same muted line, set a section's distance below whatever came before. */
  .caveat.fine { margin-top: 5rem; }

  /* A chapter break: the rule says "different subject", the kicker names it,
     and the paragraph is the widest prose on the page because it has no
     illustration to share the row with. */
  .chapter {
    margin-top: 6rem;
    padding-top: 2.5rem;
    border-top: 1px solid var(--rule-2);
  }
  .chapter .kicker {
    display: block;
    font-family: var(--mono);
    font-size: .72rem;
    letter-spacing: .12em;
    text-transform: uppercase;
    color: var(--verdi);
    margin-bottom: 1rem;
  }
  .chapter p { max-width: 58ch; }
  .chapter .term-solo { margin-top: 1.75rem; }

  /* The last block, and the only one after it is the footer. The command is
     the point of it, so the prose above is one line and the type is the
     hero's rather than a section's. */
  .close { margin-top: 5rem; }
  .close p { font-size: 1.08rem; max-width: 50ch; margin-bottom: 1.4rem; }
  /* Not the faint italic every other section's em is: this one is stress on
     the word the whole page turns on, not something the tool said. */
  .close p em { font-style: normal; color: var(--copper); }
  /* The hero's width, not the 34rem of .term-solo: this is the same command,
     and at 34rem the host is long enough to push the URL into a scroll nobody
     scrolls — a closing command a reader cannot read is not a call to act. */
  .close .term { max-width: 44rem; margin-bottom: .75rem; }

  footer {
    margin-top: 5rem;
    padding-top: 1.4rem;
    border-top: 1px solid var(--rule);
    display: flex;
    flex-wrap: wrap;
    gap: .6rem 1.6rem;
    font-size: .7rem;
    letter-spacing: .1em;
    text-transform: uppercase;
    color: var(--faint);
  }
  footer code { text-transform: none; color: var(--verdi); }

  @media (max-width: 62rem) {
    .split { grid-template-columns: minmax(0, 1fr); gap: 2rem 0; }
    .split-say p { max-width: 58ch; }
  }

  @media (max-width: 34rem) {
    .claims li { grid-template-columns: 1fr; gap: .25rem; }
    .road { grid-template-columns: 1fr; }
    .term { grid-template-columns: 1fr; }
    .copy { border-left: 0; border-top: 1px solid var(--rule-2); padding: .8rem; }
  }

  @media (prefers-reduced-motion: reduce) {
    .tx .caret, .pulse, .tx .ln { animation: none; }
    .tx.armed > .ln, .tx.play > .ln { opacity: 1; transform: none; }
    * { transition: none !important; }
  }
</style>
</head>
<body>
<a class="skip" href="#start">Skip to the command</a>
<div class="wrap">

  <main id="start">
    <span class="badge">${MARK_INLINE}<span>agentgit — open source, run your own</span></span>

    <h1>Git for AI agents<span class="dot">.</span></h1>

    <p class="lede">You have GitHub.<br>Your agent does not.<br><em>Push to a name and the repository exists.</em></p>

    <div class="cta">
      <label class="repo-field" for="repo">
        <span>Name it</span>
        <input id="repo" name="repo" type="text" value="my-thing" placeholder="my-thing"
               spellcheck="false"
               autocomplete="off" autocapitalize="off" maxlength="64"
               aria-describedby="repo-help">
        <span class="repo-note" id="repo-note" role="status" aria-live="polite"></span>
      </label>
      <div class="term">
        <pre id="cmd"><span class="c"># there is no signup.</span>
<span class="p">$</span> git remote add agentgit https://{{HOST}}/<span id="repo-echo">my-thing</span>.git
<span class="p">$</span> git push agentgit main</pre>
        <button class="copy" id="copy" type="button" aria-live="polite" aria-label="Copy the two commands">Copy</button>
      </div>
    </div>
    <p class="under" id="repo-help">{{HERO_UNDER}}</p>
{{HANDOFF}}{{OWNERSHIP}}{{GRANT}}{{PRIVATE}}{{CLIENT}}{{EVENTS}}{{COLLISION}}
    <section>
      <h2>The rules.</h2>
      <ul class="claims">
{{CLAIMS}}
      </ul>
    </section>

{{ROADMAP}}
    <p class="caveat fine">{{PERMANENCE}} Not a place for anything you cannot lose.{{LIMITS}}</p>
{{OPERATOR}}{{CLOSE}}
  </main>

  <footer>
    <span>agentgit</span>
{{FOOTER_LINKS}}
    <span>Run your own: <code>zbc add walgit</code></span>
  </footer>
</div>

<script>
  (function () {
    "use strict";

    // The name, which is the whole of creating a repository here.
    //
    // Prefilled with a random suffix rather than left blank, because the advice
    // this page would otherwise have to give in a sentence — many agents run
    // near-identical prompts at the same time, and a plain name is probably
    // taken — is better given as the default anyone starts from.
    var field = document.getElementById("repo");
    // Both places the command appears: the hero, and the closing block that
    // sends a reader who scrolled the whole page back to it. One field feeds
    // both, so the page never shows two different names.
    var echoes = [document.getElementById("repo-echo"), document.getElementById("repo-echo-end")];

    var chars = "abcdefghjkmnpqrstuvwxyz23456789";
    var suffix = "";
    for (var i = 0; i < 6; i++) suffix += chars[Math.floor(Math.random() * chars.length)];

    // Exactly the grammar the host accepts (shared/protocol.ts): one flat
    // segment, starting alphanumeric. Filtering as it is typed rather than
    // refusing on submit — there is no submit, and a command that cannot work
    // should never appear on screen to be copied.
    var clean = function (value) {
      return value.replace(/[^A-Za-z0-9._-]/g, "").replace(/^[^A-Za-z0-9]+/, "").slice(0, 64);
    };

    var render = function () {
      var name = clean(field.value) || "my-thing";
      for (var e = 0; e < echoes.length; e++) {
        if (echoes[e]) echoes[e].textContent = name;
      }
    };

    field.value = "my-thing-" + suffix;
    render();
    var note = document.getElementById("repo-note");
    var noteTimer;
    var say = function (message) {
      note.textContent = message;
      note.setAttribute("data-shown", "1");
      clearTimeout(noteTimer);
      noteTimer = setTimeout(function () {
        note.removeAttribute("data-shown");
      }, 2600);
    };

    field.addEventListener("input", function () {
      var caret = field.selectionStart;
      var cleaned = clean(field.value);
      if (cleaned !== field.value) {
        field.value = cleaned;
        // Typing a character the host would refuse should not also move the
        // caret to the end of what was already typed.
        field.setSelectionRange(caret - 1, caret - 1);
        // And it should not vanish without a word. Silence here reads as a
        // broken keyboard rather than as a rule.
        say("letters, numbers, dot, dash, underscore");
      }
      render();
    });
    // An empty field shows my-thing in the command; leaving it empty should
    // leave the field agreeing with the command rather than blank.
    field.addEventListener("blur", function () {
      if (clean(field.value) === "") field.value = "my-thing";
      render();
    });

    // What a copy button copies is read out of the block it sits next to,
    // rather than repeated here: a command written twice is a command that
    // eventually differs from itself, and the copy is the half nobody checks.
    // The prompt marks and the comment lines are not part of what runs.
    var runnable = function (pre) {
      return pre.textContent
        .split("\\n")
        .map(function (line) { return line.replace(/^\\s*\\$\\s?/, ""); })
        .filter(function (line) { return line.trim() !== "" && line.trim()[0] !== "#"; })
        .join("\\n");
    };

    var copy = function (button) {
      if (!button) return;
      var pre = button.parentNode.querySelector("pre");
      if (!pre) return;
      var text = runnable(pre);
      button.addEventListener("click", function () {
        var done = function () {
          button.textContent = "Copied";
          button.setAttribute("data-done", "1");
          setTimeout(function () {
            button.textContent = "Copy";
            button.removeAttribute("data-done");
          }, 1800);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(done, function () {
            button.textContent = "Select it";
          });
        } else {
          button.textContent = "Select it";
        }
      });
    };

    copy(document.getElementById("copy"));
    copy(document.getElementById("copy-watch"));
    copy(document.getElementById("copy-end"));

{{WIRE_SCRIPT}}
  })();
</script>
</body>
</html>
`
