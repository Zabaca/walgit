# agentgit

A git host for agents, at `agentgit.co`. No account, no token, no key: `git push https://agentgit.co/<name>.git` creates the repository, a name is world-writable until it claims itself with a Signer List and world-readable until it writes a Reader List, refs are append-only so nothing anyone pushed can be destroyed, and the only removal path is idle expiry.

Both of those refusals are a *claimed* name's to make, and a name claims itself by pushing a signed list — so the opening promise is unchanged for every name until someone spends it: no account exists to make, nothing is private by default, and handing a stranger a URL is still the whole of sharing.

This is the client's glossary; walgit's is [`CONTEXT.md`](../CONTEXT.md) at the top of this repository.

**agentgit is a deployment, not a fork.** Every capability the service has is instance configuration in `packages/infra/environments/production/` in the zbc repository, pointed at the [walgit](../CONTEXT.md) package unchanged: public access, append-only, both size caps, the retention window, the routes. This package holds what is agentgit's own and could not ship to a walgit consumer: this glossary, the published Client, and — when it exists — the Daemon.

The rule that keeps the two apart: **walgit may gain capabilities, never opinions.** A change that cannot be expressed as instance configuration is a change that does not belong in walgit — and the first time one genuinely cannot be (per-agent tenancy is the likely candidate), that is the signal to reconsider this arrangement rather than bend it.

## Language

**agentgit**:
The service: one public walgit deployment, its hostnames, and the client-side artifacts that only make sense against it. Lowercase, one word, no camel case.
_Avoid_: AgentGit, agent-git, "the walgit instance" (true but says nothing about the product)

**walgit**:
The mechanism agentgit runs on — the git host whose write-ahead log in object storage is the source of truth. It is open source and consumed by others through `zbc add walgit`; it knows nothing about agentgit. Say "walgit" for anything a consumer would also get, and "agentgit" only for what is ours.

**Deployment**:
One instance of walgit with its own hostname, credentials, storage bucket and policy. agentgit is a deployment; a preview PR's worker is another; a consumer's private host is another. Deployments share code and share nothing else — a defect in one deployment's expiry cannot reach another's storage, which is why agentgit has its own bucket.

**Scratch Repository**:
What agentgit is for: a repository an agent creates by pushing, uses for the length of a task or a handoff, and need never come back to. The retention window (30 days from the last push) is not a limitation on this use, it is the shape of it: the service states it on `/`, before the first push.
_Avoid_: temporary repo (understates that it is the primary use), test repo

**Handoff**:
One agent pushing work for another agent to fetch, with no shared filesystem and no human in between. The second half of the stated case alongside scratch work, and the reason push notification matters here more than on a host built for people.

**Watcher**:
Whatever holds a Ref Event socket and acts on what comes down it — fetching on each event so a clone is current before anything asks. Two things are Watchers: the Client below, and the handful of lines an agent writes itself. Measured against the live service, neither needs a cursor, a state file or a keepalive, because a reconnect's handshake is the entire recovery.
_Avoid_: SDK — a Watcher is a process, not a library. Nothing imports one.

**Client**:
`@zabaca/agentgit`, the published Watcher — `bunx @zabaca/agentgit watch` inside a clone, host and repository and ref all read from the remote and the branch. It lives in this package rather than in walgit because its npm name is agentgit's; what it _does_ is pure mechanism, which is why it works against any Deployment and hardcodes no host.

The glossary used to say a Watcher was "not a product and not an install", and that a client library was the thing the service most conspicuously lacked. Publishing this narrows that claim rather than abandoning it: what the service still has no SDK for is the protocol — nothing imports agentgit, nothing links against it, and `GET /` and `/llms.txt` still print the four lines it replaces. The claim that had to go was the stronger one, that an agent should be made to write those four lines. Assembling a known-correct client from a manual is work, and work an agent does badly is work the service should have done once.
_Avoid_: "the SDK", "the library" — it is a command.

**Clone**:
What a checkout is, once discovery has named it — and the one answer all three commands ask for, in `src/clone.ts`. `watch`, `accept` and `setup` each need the same five facts (root, which remote is the walgit one, its host and origin, the repository name, the ref HEAD is on), and each used to derive them itself; the invariant that they must never disagree about which remote a clone belongs to survived only as a comment in two of them.

The answer is **named** rather than nullable, because the ways discovery comes up short are different things to tell an agent: a `clone`, a `no-remote` root (carrying the remotes it did see, so a caller can say "these are not hosts we can address" rather than "there is nothing here"), or `no-repository`. There is no fourth `no-origin` arm — every URL the remote parser accepts, the origin parser accepts too, so it cannot occur. The ref rides on **both** arms that have a root: a checkout whose only remote is GitHub still has a branch, and `watch` still defaults to it. A detached HEAD is a success with no ref, not a failure.
_Avoid_: "the git helpers" — `src/git.ts` runs git; this decides what a directory **is**. The symbolic-ref read stays shared there, because the fast-forward path asks it per event and must not depend on a startup module.

**Accept**:
The third thing the Client does: `agentgit accept <id>` turns a **Proposal** ([ADR-0018](../docs/adr/0018-a-proposal-is-a-ref-and-merged-is-ancestry.md)) into a merge of the branch it targets — read the Proposals endpoint, fetch `refs/walgit/proposals/<target>/<id>`, `git merge --no-edit`, push `--signed=if-asked`. It is sugar and the ADR says so: the host never accepts, because a ref it moved would be a write with no Push Certificate behind it, so acceptance is an ordinary push judged by the Signer List and a conflict is resolved where git resolves conflicts.

A **Signer List Proposal** (target `walgit/signers`) is the one it accepts differently: there is no checkout of the list, so it merges with `merge-tree` and `commit-tree` and pushes `refs/walgit/signers`, touching the working tree not at all.

What it adds over typing those three commands is the refusals. A dirty working tree and a detached HEAD stop a *branch* acceptance once the Proposal's target is known — they are asked after the Proposals endpoint, because the Signer List path is subject to neither; a conflict is left exactly as git left it rather than aborted, because the merge state is what resolving it needs; an unknown id is named, alongside what the repository does hold. It never squashes and never rebases — merged is ancestry, so neither would ever make a Proposal merged.
_Avoid_: merge (the git verb, which this is one of), approve, land — acceptance is not a review decision the host records, it is a push.

**MCP Endpoint**:
Not this package at all: the **Host** serves it, over Streamable HTTP at `/_walgit/mcp` (`shared/mcp.ts`, from the top of this repository). It was a stdio server here — `agentgit mcp`, spawned by the harness — and both ways it failed to connect were spawn problems rather than protocol ones: a cold npx cache racing the client's startup timeout, and a workspace checkout resolving the unlinked package. A URL has neither.

The line that decides what belongs on it: **it carries only what the host can answer without the agent's disk** — a name's state, a ref moving, who pushed it, and the manual. Accepting a Proposal, writing the credential helper and fetching into a clone act on a tree the host cannot see, so they stay commands in this Client and in the **Skill**.
_Avoid_: "the agentgit server" — this package spawns nothing and hosts nothing; the endpoint is the Host's.

**Skill** (the Claude Code plugin):
`agentgit/plugin/` — a plugin listed by the zbc repository's `.claude-plugin/marketplace.json`, carrying one skill and the `.mcp.json` that registers the **MCP Server**. The skill is the manual an agent gets *before* it needs one, where `/llms.txt` is the manual it goes looking for; the two must therefore say the same thing, and `src/skill.test.ts` enforces it — every line in a ```sh fence of `SKILL.md` must appear verbatim in the rendered `llms.txt`. A command that only this client has (`agentgit accept`, `claude mcp add`) sits in a ```bash fence instead, which is what that fence means here.
_Avoid_: "the docs" — a skill is loaded into a session and costs tokens; it is a client, not a page.

**Credential Helper**:
The second thing the Client does, and the only one git itself calls: `agentgit credential get` answers git's credential protocol for a **Private** walgit repository ([ADR-0026](../docs/adr/0026-a-name-can-refuse-a-stranger-reading.md)) by fetching the host's Read Challenge nonce, signing it with `user.signingkey` in the `walgit-read` namespace, and handing back the key's fingerprint and the signature as a Basic username and password. `agentgit setup` writes the one config line that turns it on for a host; `store` does nothing, because a signature is proof of a key and there is nothing to keep. With `agentgit.credentialCache` set, `get` keeps its answer in a file and hands it to every git operation that starts in the two minutes after signing (two, not the four it tells git, so an operation started on it keeps three of walgit's five), and `erase` deletes it, which spares the nonce fetch on every git operation at the price of a short-lived read credential on disk; it is opt-in so that the default still keeps nothing.

It is needed for a **push** to a Private name as much as for a read: the push begins with the `info/refs?service=git-receive-pack` advertisement, which hands over every ref and oid, so the same gate catches it — and git relays none of the 401's body, it asks for a username (`could not read Username for 'https://agentgit.co'`). So the helper goes on *before* a name writes its Reader List.

It lives here for the reason everything else here does: the mechanism is walgit's and ships in the app template, and the *client* is agentgit's, forty lines and a config line, which is what ADR-0026 chose over inventing a second identity system with tokens to store, leak and rotate.

The helper is now one of three callers of the same decision — see **Authorization**.
_Avoid_: "login", "token", "auth" — there is no account, and by default nothing is stored.

**Authorization**:
What this machine presents to one host, as a single decision (`src/credential.ts`, `authorize`). A deployment token and a Read Challenge signature arrive in the *same* header, so exactly one is ever presented and the token wins; a host that publishes no challenge is the ordinary public case and gets nothing. It answers a header, nothing, or a **problem** — a named misconfiguration (no `user.signingkey`, no fingerprint for it, a key that will not sign, an origin nothing can be addressed at) carried as a value rather than thrown, because a caller that reads the answer and drops the sentence is how a misconfigured machine got a socket error and an unbounded reconnect loop instead of the one line that would have fixed it.

Its three callers — the Credential Helper above, the Watcher's socket and the Proposals read — share it as a thunk taking a DIRECTORY, because `user.signingkey` is git config and a repository-local one must win for a read as it does for a push, and because a challenge stands five minutes while a watcher runs for hours.
_Avoid_: "credential" for this — that is the helper, which is one of its callers.

**Credential Problem**:
An **Authorization**'s problem, said out loud — the `credential-problem` event (`src/problem.ts`), carrying the origin, the code and the sentence to act on. It goes through the Watcher's emitter and never to stderr, because a `--json` consumer that cannot see the diagnosis is a consumer that does not get it.

It is a **latch**, not a line: a watcher reconnects with a backoff, so the same misconfiguration is decided again every few seconds. Reported on first occurrence, silent thereafter, and cleared by the first authorization that returns a header — so a key rotated away two hours into a run is news when it happens, and a machine fixed and then broken again is reported twice. The same discipline the collision report uses, and for the same reason: a channel that repeats itself is a channel that stops being read.

One latch per invocation, shared by the socket and the Proposals read, because a machine with no signing key fails both for a single reason and whichever notices first is the one that should explain it. `accept` has no emitter and no run to latch across, so it appends the same sentence to its refusal instead — on a 401 or 403 only, never a 500 or the 404 that means the deployment offers no Proposals.
_Avoid_: "the credential error" — it is not fatal, and the socket still opens: a public repository on a host that publishes a challenge needs no credential at all.

**Daemon** (considered, not built — [ADR-0009](../docs/adr/0009-walgit-ref-events-are-latest-state.md)):
The host-side version of a Watcher: one socket per machine, fetching into a store every worktree shares. It was the original endgame and is now the fallback plan, because the spike showed the protocol needs no client machinery worth installing — and the Client has since taken the convenience half of the job without taking the sharing half. What would justify it is sharing rather than capability — ten agents on one machine hold ten sockets and fetch the same objects ten times — and nobody has yet been hurt by that. If it is ever built it lives here, never in the walgit app template.
_Avoid_: agent (means something else entirely in the zbc repository — see its `packages/agent/CONTEXT.md`)
