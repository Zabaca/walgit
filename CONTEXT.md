# walgit

A git host where object storage holds the write-ahead log and is the source of truth, and the bare repo on local disk is a disposable cache (ADR-0007, `docs/adr/`). Every term below is a consequence of that sentence, and each names a file under `src/`. It serves git smart-HTTP — the only transport — from a Cloudflare Container behind a thin Worker (ADR-0008).

This is walgit's glossary; its client has its own in `agentgit/CONTEXT.md`. This glossary travels with the package, so a consumer who runs `zbc add walgit` gets the vocabulary along with the code.

**walgit is the mechanism, not a product.** A deployment of it may be a product — agentgit is one — but the rule in both directions is: _walgit may gain capabilities, never opinions_. Anything specific to one deployment must be expressible as instance configuration, or it does not belong in this package. Every capability here defaults to off.

## Language

**Shared Kernel** (`shared/`):
The runtime-neutral third directory beside `src/` (the container process) and `worker/` (the Cloudflare Worker). Its rule is one sentence — _`shared/` imports no runtime, and both halves may import it_ — and it is enforced rather than asserted: `shared/` is the only directory in both TypeScript programs, so a module there is typechecked against bun's ambient types and against the Workers runtime's (ADR-0010). It holds what both halves have to agree on exactly: the wire contract (`protocol.ts`), credential reading, limit reading and formatting, and the ref-event, telemetry and landing-page logic.
_Avoid_: common, util, lib — none of them says why a module qualifies

**Write-Ahead Log** (the WAL):
The ordered sequence of packfiles under `repos/<repo_id>/wal/`, and the source of truth for a repository. A push is not acknowledged until its entry is published to it. Object storage, not a filesystem and not a database — swappable through one adapter (`store.ts`).
_Avoid_: the bucket (names the backend, not the log), the archive

**Index**:
`index.json` — one object per repository carrying the sequence number, every WAL Entry, the **full ref state**, the Compaction Frontier and outstanding Tombstones. Refs live here rather than in a relational store, which is the point: there is no database to operate. Publishing a push means winning a conditional PUT on this object.
_Avoid_: the manifest, the metadata, the database

**WAL Entry**:
One packfile published to the log, by one push or by one compaction, identified by a monotonic `seq` and content-addressed by its sha256. Uploading a pack does not make it an entry — only the Index naming it does.

**Cache**:
The bare git repo on local disk. Disposable by definition: it can be deleted at any moment and rebuilt from the log, it is reconciled against the Index on every access, and nothing may be served from it that the log has not confirmed. Provisioned by `cache.ts`; git's own housekeeping is disabled on it, because a cache that repacks itself behind the log's back is a cache that disagrees with it.
_Avoid_: the repo (ambiguous with the repository the log describes), the replica, local state

**Snapshot**:
A point-in-time copy of the container's root filesystem — and so of every Cache on it — taken on the way to the idle stop and restored by the next start, when `WALGIT_SNAPSHOTS` is on (`shared/container-snapshot.ts`). Not a backup and not a second source of truth: a restored disk is a Cache like any other, reconciled against the Index on first access, so a Snapshot can only change how much a wake re-syncs, never what it serves. Tied to the image it was taken from and never restored onto another.
_Avoid_: backup, volume, persistent disk — each implies the disk is authoritative

**Reconcile**:
Force the Cache's refs to match the Index. Always one-directional — whatever the disk believes is discarded — and written as a single `packed-refs` file. A ref whose object is absent is reported rather than written: a stale clone is survivable, a broken one is not.

**Materialize** (walgit sense):
Rebuild a Cache from the Write-Ahead Log: download every WAL Entry above the Compaction Frontier, place its pack, then Reconcile. The container sleeps when idle and its disk is wiped on restart unless a Snapshot is restored, so this is the normal path on ordinary first access after an idle pause, not disaster recovery.

**Compaction**:
Repack a repository into a single WAL Entry that supersedes everything at or below the sequence number it started from, so a cold Materialize replays one entry however many pushes the repository has taken. A repack, never a rewrite: the history it encodes is identical, object for object, and refs are never touched.

**Compaction Frontier**:
The sequence number at or below which entries are superseded and no longer needed to restore. Materialize downloads from it forward; it only ever advances.

**Lease**:
The per-repository claim a node takes before compacting, so two nodes cannot both repack and both advance the frontier. It expires, because its holder is a process in a container the platform may stop at any moment — a lease only a graceful release could clear would wedge compaction for a repository permanently.

**Tombstone**:
A superseded WAL object recorded in the Index as scheduled for deletion, with the instant before which it must not be deleted. The delay is the whole mechanism: a compaction's compare-and-swap is instantaneous and a restore that read the Index a moment earlier is not.

**Orphan**:
A WAL object under a repository's prefix that the Index does not name — almost always a pack uploaded by a push that then lost the compare-and-swap, since rejecting at `reference-transaction` does not unwind the upload. Discovered by diffing the prefix against the Index rather than recorded at rejection time, and collected only once provably older than the slowest plausible restore.
_Avoid_: garbage (says nothing about why it is there), leaked object

**Free Name**:
A repository id nobody has pushed to. It is not an error and not a 404: `ls-remote` on one exits 0 with no
output, and a clone of one reports an empty repository — a name comes into existence by being **pushed** to,
so a READ of a free name must answer emptily and leave nothing behind on disk.

**Ref-less Read**:
A read (`info/refs?service=git-upload-pack`, `git-upload-pack`) of a repository the **Index** holds no refs
for — a Free Name, or a name whose repository exists but has never taken a push. walgit answers these itself
(`src/empty-read.ts`) instead of handing them to `git http-backend`, above `ensureRepo`, so nothing is
created. It is not only tidiness: `upload-pack` answers the second round of a `push.negotiate` negotiation
against a ref-less repository with a `packfile` section where the client demands `acknowledgments`, so the
first push to a name printed `fatal:` before succeeding — which an agent reads as a refusal. Pushing
(`git-receive-pack`) is untouched, and the moment a repository holds one ref this path is never taken again.

## The web view

**Browse**:
Reading a repository in a browser: the list at `/repos`, and under it `/<name>` and `/<name>/tree/<ref>/<path>` (a directory), `/<name>/blob/<ref>/<path>` (a file), `/<name>/raw/<ref>/<path>` (its bytes) and `/<name>/commits/<ref>` (the history). One Advertised capability (`WALGIT_WEB`, `caps.web`), default off like every other. The list is a fold over Indexes and is answered at the **edge**, off the log, so it never wakes the container; a repository page needs git objects, which only the **Cache** holds, so it is answered by the container at `/_walgit/browse` and rendered at the edge. A Browse is a **read**: it never creates a name, and it is behind exactly the gate a clone is behind — the deployment credential, then the **Read Challenge** on a **Private** name.
_Avoid_: the UI, the website, the dashboard (it shows what the log holds; it operates nothing)

**Compare**:
One more **Browse** read: `op=compare&base=<ref>&head=<ref>` on `/_walgit/browse`, answering the head against its merge base with the base (three-dot) — the merge base, a per-file summary (added/modified/deleted/renamed, line counts, binary), totals and the unified diff, or the diff alone as text. Both sides are **Browse Refs**. Bounded at 300 files and 1 MiB of diff (`COMPARE_MAX_FILES`, `COMPARE_MAX_DIFF_BYTES`, `shared/browse.ts`), marked `truncated` past either while the totals still count every file. Gated as every Browse is, Scoped Tokens included.
_Disambiguate_: not a **Proposal**'s `merged`, which is ancestry and reads no diff; and not a **Host Merge**: a Compare reads and moves nothing.

**Browse Ref**:
What a browse URL is allowed to name: an entry in `index.refs` — with `refs/heads/` or `refs/tags/` allowed to be left off — or a full forty-character oid. Never a `HEAD`, an abbreviation or a rev-parse expression: whatever is accepted reaches `git ls-tree`, `cat-file` or `git log` as an operand, and the **Index** rather than the **Cache** is what decides, because the disk is a cache. A branch name may contain slashes, so the URL remainder after the page kind is split by **longest ref prefix** — `feature/x/src` is the branch `feature/x` and the directory `src`. The same split serves all four kinds.

**Blob Cap**:
How much of a file a **Browse** will put on a page: 1 MiB (`BLOB_MAX_BYTES`, `shared/browse.ts`). Asked of git's object header BEFORE the content is read, so a file above it never reaches the container's memory — a bound on work, not on bytes shipped. Above the cap the page offers only the **Raw** link, and a file holding a NUL byte is reported binary and shown the same way: walgit has no text to show and will not invent one.
_Avoid_: max file size (it is a rendering rule, not a storage limit — `WALGIT_MAX_REPO_BYTES` is that)

**Raw**:
A blob's bytes, served as themselves at `/<name>/raw/<ref>/<path>`. Uncapped, because it is the answer FOR a file too large to render, and **typed by its content and never by its name**: text is `text/plain; charset=utf-8` with `nosniff`, anything else is an `application/octet-stream` attachment. That rule is the web view's load-bearing one — a repository holds whatever was pushed to it and walgit serves it from the same origin as every other walgit page, so a pushed `index.html` returned as HTML would be stored XSS against the deployment.

**History Cursor**:
How a reader pages through `op=log`: `?before=<full oid>`, fifty commits a page. The cursor is the LAST commit the previous page SHOWED rather than the first it did not, so a page is built only out of commits a reader has been handed — inclusive to git, exclusive to the reader, reconciled by dropping it (`src/browse.ts`). Anything but a full oid is `400` and never resolved against the **Cache**: unlike a **Browse Ref** or a path it is not a thing that might have existed.

**README** (walgit sense):
The first of `README`, `README.md`, `README.txt` at a tree ROOT, case-insensitively and in that order, carried with the listing and shown as escaped text under it. Never rendered: there is no markdown renderer here and no sanitiser walgit owns, and turning bytes somebody pushed into markup on walgit's own origin is the one thing the web view must not do.

**Default Branch** (walgit sense):
`main`, else `master`, else the first branch by name — computed from the **Index** and never from the Cache's `HEAD`, which on a node that has just **Materialized** is whatever `git init` left behind. A repository holding only tags has none, and that is `null` rather than a tag standing in for one.

## Ref events (ADR-0009)

**Ref Event**:
A message telling a subscriber that a watched ref is now at a given sha. Latest-state, never a replayed history: there is no cursor, no `since`, and no sequence number on the wire. A deletion is the same message with a null sha. When the ref is a branch and the move landed Proposals, it also carries `merged` — their ids — so a Watcher on `main` learns a Proposal landed without a second call; the field is absent, never empty, when it landed none, and a Handshake never carries it, because nothing moved. That is not a second kind of state: it is a property of the move, computed in `post-receive` by the same ancestry walk the Proposal read surface uses, and a subscriber that was disconnected reads what is open from `GET /<name>.git/proposals` instead.
_Avoid_: notification (implies delivery to an endpoint, which is exactly what this is not), webhook (that is the **Push Webhook**, below)

**Watch**:
A subscriber's declared interest — a repository, optionally narrowed to named refs. Omitting the refs means every ref in that repository. Capped per connection at 64 repositories and 256 refs each, with no wildcard across repositories.

**Handshake**:
The first exchange on a subscription, in which the subscriber is told current state for everything it watches. It is what makes connect and catch-up one operation, and what makes a dropped socket cost nothing but the reconnect.

**Fan-out**:
The `WalgitEvents` Durable Object holding every subscriber's socket and the ref state those subscriptions need. One globally, not one per repository: a hibernatable socket lives in exactly one Durable Object. It holds a derived cache and asks the container when it does not know — the Index remains the source of truth and gains no field for this.
_Avoid_: the hub, the broker

**Announce**:
The container telling the Fan-out that refs moved, over `/_walgit/announce`, from `post-receive` — after the compare-and-swap has won and the push is durable, never from `reference-transaction`, which would announce a push that then loses. Authenticated, off the push's latency path, and never able to fail a push.

**Push Webhook**:
One HMAC-SHA256-signed POST per moved ref to the single URL a deployment's operator configured (`WALGIT_WEBHOOK_URL` + `WALGIT_WEBHOOK_SECRET`), for a receiver that cannot hold a Watch open. It is the Announce's sibling, not a second source of truth: the same `post-receive` announcer produces both from the same ref changes, so it fires only for a durable push and for anything that moves a ref through that path. Unlike a Ref Event it is delivered at least once — bounded retry with backoff, a stable event `id` to de-duplicate on — because a URL has no Handshake to catch up through; it is still not a log, and an event whose attempts all fail, or whose retries a container restart interrupts, is dropped. Its delivery never fails or slows a push.
_Avoid_: callback, notification (for the stream, which this is not)

**Coalesce Window**:
The 250 ms in which one socket gets at most one message for a given repository and ref. A second move inside it REPLACES the queued message rather than joining it, so what a subscriber receives when the window elapses is the newest sha, once. It is a rate bound and not a reaction to a slow reader: the Workers runtime reports no backlog for a socket (no `bufferedAmount`), so there is nothing to react to. Sound only because a Ref Event is latest-state.
_Avoid_: backpressure, throttling, debounce (each implies a reader being watched, or a message being dropped rather than superseded)

## Provenance (ADR-0011)

**Push Certificate**:
The small signed document a `git push --signed` carries: the pusher's claimed key, the pushee, the nonce this host issued, and every ref the push moves — with an SSH signature over all of it. A `receive-pack` capability, not a transport one, which is why it works with no SSH anywhere. Advertised if and only if the receiving repository has `receive.certNonceSeed`, so that one config key is the whole of "this deployment takes signed pushes".
_Avoid_: the signature (the certificate is the document; the signature is one field of it), the token

**Nonce Window**:
How stale the nonce in a Push Certificate may be and still be this host's — `receive.certNonceSlop`, written beside the seed at 300 seconds. Not a tuning knob: git derives the nonce from the second it was minted in, and a push over smart-HTTP is two requests that mint one each, so with git's default of zero only a round trip that stayed inside a single second reports `OK` and every other one reports `SLOP`. Unset, the capability works by luck — anonymous where it should be attributed, and refusing the owner on a name held by a Signer List. It is also the replay window for a captured certificate, so it is bounded rather than generous.
_Avoid_: nonce timeout, clock skew allowance (it measures the round trip, not a clock disagreement), grace period

**Signer**:
The key that signed a push, named by its fingerprint (`SHA256:…`). A key, never a user or an account — neither exists here, and either word would imply a registry walgit deliberately does not have.
_Avoid_: user, account, identity, owner (the last is reserved for a permission system that does not exist)

**Provenance**:
The recorded fact that a Signer moved a given ref — an optional map in the Index, ref → `{ signer, ts }`, written by the same compare-and-swap that publishes the push. Latest-state per ref like everything else here: there is no provenance history, because the audit trail of _content_ is the commit graph.
_Avoid_: identity, attribution log, audit trail

**Provenance Read**:
`GET /_walgit/provenance?repo=<id>` — the whole of reading Provenance back: one repository, the Index's map as it stands, `{}` when nothing has been signed. Behind exactly the credential a clone of that repository needs, so a public deployment answers anyone and a token-gated one answers nobody else; there is no second authorization model. Deliberately not a Ref Event — that wire is latest-state and says only that a ref moved and to what (ADR-0009), while Provenance has a different lifetime and a different reader.
_Avoid_: the provenance API, the audit endpoint

**Source** / **Per-source limit**:
Who one push is counted against, and the counts a deployment bounds it by in a window: new repositories, pushes, and pushed bytes (`src/rate-limit.ts`). The Source is the tenant when the push carries a verified **Scoped Token** with a `sub` claim — one bucket for that `sub`, across all its repositories and addresses, because hosted agents share cloud addresses — and otherwise (no scoped token, one without `sub`, the admin credential) the IP the edge saw (`cf-connecting-ip`, falling back to `x-forwarded-for`). The two key spaces are separate, so a `sub` never shares a bucket with an address, and an unverified claim is never a key. Off unless configured, like every capability here. A request walgit cannot attribute to a Source is not limited, because pooling the unattributable into one bucket would let the first such request throttle every other. The verdict is reached at the smart-HTTP handler, the only layer that sees both the Source and the repository; it is **spoken** by `pre-receive`, because a status code on that route reaches git as `RPC failed; HTTP …` — a transport fault, which a client retries — while stderr from the hook reaches it as the same `remote:` reject line a size cap produces. The window is in memory and a container restart forgives it: over-forgiving is the safe direction, and a durable write per push would cost more than the spike it is there to make cheap.
_Avoid_: rate limiting the repository (nothing here is per repository), throttling (nothing is slowed — a push is served or refused), the client's identity (a Source is a verified tenant or an address, never a claimed who)

**Advertised capability**:
What the three agent-facing documents say a deployment can do, rendered from the thing that enforces it and never written as prose. The derivation has one owner — `shared/capabilities.ts`, whose `capabilitiesFrom(env)` returns the `Capabilities` that the plain-text `GET /`, the landing page and `/llms.txt` all render from, that `pre-receive` takes its size caps from (`limitsOf`), and that the Worker claims the event socket on. A capability with no field there is not advertised; a field added there fails to compile at every construction site until it is answered. Signing joins the size caps, the retention window and the stream under this rule: with no `WALGIT_PUSH_CERT_SEED`, none of the three mentions signing, keys or Provenance at all. Sharper here than for a cap, because a client asking to sign a host that does not advertise `push-cert` is refused by its OWN git — the agent finds out only after it has written the push. The stream is the same rule read across two variables: `events` is true only when `WALGIT_EVENTS_URL` and `WALGIT_EVENTS_TOKEN` are both set, because the token alone claims a socket the container's `post-receive` has nowhere to announce to — an advertised stream that never delivers.

Ownership is read at **two strengths**, and they are two fields rather than a rule anyone remembers. `namesCanRefuse` is `WALGIT_SIGNER_LISTS` alone and is what any sentence that only says what `pre-receive` refuses is rendered from, because the hook refuses on that flag by itself: on a deployment that sets it with no seed, a claimed name refuses *every* push, so "world-writable" is more wrong there rather than less. `namesCanBeClaimed` is that flag AND a seed, and is what any sentence that sends somebody off to **claim** a name is rendered from, since without a seed they would be claiming it with an unsigned push and locking themselves out. A renderer asks for the strength it needs and never combines the two flags itself.

Privacy is a **third strength** on the same axis: `namesCanBePrivate` is `namesCanBeClaimed` AND `WALGIT_PRIVATE_REPOS` AND `publicAccess`, and every Private sentence in every document is rendered from it and from nothing else. It is not the seed alone, because a Reader List lives in the Signer List's tree and is written by a push that list judged — on a name anyone may write to it protects nothing — and it is not the signer-list flag either, because turning on ownership must not acquire read gating as a side effect. `publicAccess` is in it for a transport reason rather than a policy one: a Read Challenge is Basic auth in the one `authorization` header a deployment token occupies, and the token gate answers first, so on a credentialed deployment no reader can present a signature at all and a Private repository is unreadable by everyone, unless that deployment admits keys (`admittedKeys`, see **Admitted key**), which is its own field and leaves this one a public server's.

They teach unevenly on purpose: `/llms.txt` teaches holding a name, the landing page argues for it in a section of its own, and the plain-text `GET /` teaches it nowhere. The terse document is read mid-task against a byte budget, and ownership's failure lands on our server, in our words, at the moment it is relevant (ADR-0012); all it carries is two corrections — the clause that stops it promising nothing is refused for being unsigned, and the access bullet that stopped promising every repository is world-writable. Privacy is taught the same way and for the same reasons, with the same split of labour one rung further: `/llms.txt` carries the `readers` file, the credential helper and the by-hand exchange; the landing page moves its `Private` roadmap row into `The rules.` as a term beside Append-only and Public; `GET /` takes nothing at all — a helper, a config line and an exchange do not fit in the thirty bytes it has left under its budget, and the 401 the refused reader actually gets carries the helper and the config line (ADR-0026).
_Avoid_: feature flag (there is no flag; the seed IS the capability), policy / facts (the three superseded types — `InstructionsPolicy`, `LandingFacts`, `LlmsFacts` — were one concept spelled three ways)

**Fail open**:
The rule the whole capability is built to: a missing, malformed or unverifiable certificate, a bad nonce, or a verifier that is absent or throws records no Signer and **accepts the push**. Provenance is metadata and must never become a new way for a push to fail — anonymous pushing is first-class and stays that way. It has exactly one exception, and it is confined to a repository that holds a Signer List (ADR-0012): there, an unestablished Signer refuses the push. Nowhere else is a push refused for who signed it. Writing an unusable list is refused on any repository, but that is a verdict about the file, not about the Signer.

## Ownership (ADR-0012)

**Signer List**:
The key fingerprints a repository names, written to `refs/walgit/signers` — a COMMIT whose tree holds a file called `signers`, one `SHA256:…` per line, blank lines and `#` comments ignored. That the mechanism is a ref is the whole design: claiming a free name is pushing it, granting is a commit that adds a line, revoking is a commit that removes one, and reading it is `git ls-remote`. A commit chain rather than a blob-valued ref, because a blob fails `merge-base --is-ancestor` with exit 128 and the append-only judge reads that as a rewrite — a blob list could be created once and never edited.
_Avoid_: allowed signers (that is OpenSSH's registry file, which walgit deliberately does not have), the ACL, the owner list

**Claim**:
The recorded fact that a repository holds a Signer List — an optional repo-level field in the Index carrying the resolved fingerprints and when they landed, written by the same compare-and-swap that publishes the push that moved the ref. The ref is authoritative and this is a derived copy, safe because it is written atomically with the ref, derived from bytes in the same push, and replayed with it by a restore. It exists so the refusal never has to read a git object: the Cache is disposable, and ownership cannot depend on it being materialized.
_Avoid_: owner, ownership record (both imply a permission system rather than a first-mover fact), ACL

**Unclaimed**:
A repository with no Signer List, which is every repository until someone writes one. Absence has one spelling — the field is absent from the Index and omitted from the read — so there is no second way to say it. Nothing is refused on an unclaimed name except a list walgit cannot record.

**Empty list** / **unreadable list**:
The two ways writing a list is refused, on claimed and unclaimed names alike, because both are about losing a name rather than defending one. An empty list — including a deletion of the ref — would leave the name claimable by the next stranger, so a compromised key could give it away rather than merely keep it. An unreadable one — not a commit, no `signers` file, a line that is not a fingerprint, or a file too large to read without risking a silent truncation — would leave an agent believing it holds a name it does not.

**The gate**:
The verdict that makes a Signer List mean anything: while a repository has one, a push not signed by a listed key is refused. Pure over three inputs — the Signer this push established, the list as it stood before it, and the ref changes — and reached in `pre-receive` before the pack is uploaded, so a refused push costs no object-store write. It leads the push's verdicts, ahead of append-only and the size caps, because every one of those is about WHAT was pushed and this one is about whether the pusher may push here at all.
It is asked **twice**, and it is the only verdict that is. `pre-receive` answers before the upload, which is where a refusal is free; the compare-and-swap that publishes asks it again against the Index it is committing onto, which is where the answer is true — a name that was free when a push was judged can be claimed while its pack uploads, and append-only would make that stranger-write permanent. The second asking reads the claim as it stood before this push applies its own, so the founding push still lands — and a push spanning several transactions is not judged by the list an earlier transaction of the same push installed. Append-only and the size caps are not re-asked, because they judge what was pushed, which cannot change underneath the push.
Its flag is `WALGIT_SIGNER_LISTS`, and it is turned on beside `WALGIT_PUSH_CERT_SEED`, never without it: the seed is what makes `git-receive-pack` advertise certificates at all, so with no seed every push to a claimed name is refused as unsigned and no client can sign its way out. The gate does not check for the seed, because refusing an unestablished Signer is exactly what stops breaking verification from being the way around it.
_Avoid_: authorization, permission check, access control (there are no accounts, no roles and nothing to grant but a line in a file)

**Not listed** / **unsigned** / **unverified**:
The three ways the gate refuses, and they are three rather than one because the thing to go and do differs: a key the list does not name, a push carrying no certificate, and a certificate walgit could not turn into a key. The last two are Fail open's one exception — told to sign, an agent that already signed re-sends the same failing signature forever.

**A grant governs the next push**:
The list that judges a push is the one that stood before it, so a push may move the list and a branch together and the list it installs applies from the following push. The founding push needs no exception written for it: an unclaimed name refuses nothing. The same sentence is why a revoked key is refused on its next push and keeps everything it already pushed — append-only still means append-only, and nothing here is retroactive.

## Privacy (ADR-0026)

**Reader List**:
The key fingerprints a repository lets read it, written to a file called `readers` in the same tree as `signers`, on the same `refs/walgit/signers` commit chain, in the same format and under the same size cap. Signers read without being listed, so the file names who may read WITHOUT being able to write — the handoff case. Written the way the Signer List is written: a signed push by a listed Signer, judged by the list that stood before it. Unlike a Signer List an empty one is valid, because it loses nothing: the signers still read.
_Avoid_: ACL, permissions, collaborators, access list

**Private**:
A repository whose tree holds a Reader List. Presence is the whole switch: no marker, no flag on the name, and its opposite is "world-readable", not Public — that word already names a Deployment that asks no credential at all, and a Private repository can exist on one. Only a claimed name can be Private, because there is nobody to be private from until a name holds a Signer List; a Reader List on an unclaimed name is an unreadable list and refused as one. Reversible by a commit that removes the file, and never retroactive: a clone taken while the name was world-readable is a clone.
_Disambiguate_: `WALGIT_PUBLIC` is deployment-wide and about tokens; Private is per-repository and about keys.

**Read Challenge**:
How a reader proves a key over smart-HTTP, where git signs nothing on fetch. The host publishes a nonce; the client signs it with the same key that signs its pushes and presents the signature as its credential; the host verifies it with the same verifier a Push Certificate gets and looks the fingerprint up in the Reader List. Signed under its own namespace so a Read Challenge can never be replayed as a Push Certificate or an SSH login. Every read a Private repository has — clone, fetch, the Provenance Read, a Watch on the event stream — is behind this one gate and no other.
_Avoid_: login, token (there is none; the signature is the credential), auth

**Admitted key**:
A key a server that asks for a credential lets in: its fingerprint is in `WALGIT_ADMITTED_KEYS`. It proves itself by the Read Challenge and reads a repository only where the Signer List or Reader List names it. It pushes where the Signer List names it, by a push signed with that same key; a key that is only a reader pushes Proposals. It claims a name nobody has by a push that also writes a list naming it, and a repository without a list is closed to it. It reaches nothing else. On a server with the setting a token is judged by its own grant and not by the lists: the admin token writes any list, which is how a repository is handed to a key and taken back, and a one-repository write token is judged by the list only where it changes it. It needs `WALGIT_SIGNER_LISTS`, `WALGIT_PUSH_CERT_SEED`, `WALGIT_PRIVATE_REPOS` and the object store, and means nothing on a Public deployment (ADR-0032).
_Avoid_: identity, user, account, allowed signer

## Proposals (ADR-0018)

**Proposal**:
A ref under `refs/walgit/proposals/` that names a commit its pusher wants in a target ref. It is a ref and a Push Certificate and nothing else: the host keeps no record of it beyond the Index, requests nothing of anyone, and derives its state from git ancestry rather than storing one. The ref reads `refs/walgit/proposals/<target>/<id>`, where the **last segment is the id** and everything before it is the target — so a target may itself contain slashes (`feat/login`) and nothing has to be fetched to know what a Proposal is for. The target is a branch, or the one non-branch target `walgit/signers` (see **Signer List Proposal**). `pre-receive` refuses one whose target does not exist, whose target is neither a branch nor that one (any segment beginning `refs/`), or whose tip is not a commit: append-only means a ref written here is written for good, so junk is refused before it is stored or never. Deployment-wide and off by default (`WALGIT_PROPOSALS`); with the flag off the namespace is an ordinary one under the ordinary gate.
_Avoid_: pull request (GitHub's, and already means a GitHub PR elsewhere in the repository), merge request, change request (an approval-board ticket), PR

**Merged**:
A Proposal whose tip is an ancestor of its target ref's tip. Computed on read, never recorded, so it is only ever true because someone with the right to write the target pushed a fast-forward or a true merge of the Proposal's tip — or, where a deployment sets `WALGIT_MERGE`, asked the host for a fast-forward **Host Merge**. A squash or a rebase of it does not merge the Proposal, and a Proposal is never Merged by anything but ancestry.
_Avoid_: closed, accepted (nothing records an acceptance), landed

**Signer List Proposal**:
A Proposal whose target is `walgit/signers` — `refs/walgit/proposals/walgit/signers/<id>` — carrying the Signer List's `signers` file with a line added. It is how a stranger **asks to be listed**, which is the one thing the refusal could otherwise only tell it to get somebody else to do. It moves nothing: `refs/walgit/signers` is still written only by a key the list already names, so the list changes when a Signer accepts and not before. The target's spelling is the ref with `refs/` dropped, and it is exact — `walgit/signers/deeper` is an ordinary branch name. `agentgit accept` lands one without a checkout (`merge-tree` + `commit-tree`, then a signed push of the list), because nobody has the list checked out and an agent's own work must not move to accept one.
_Avoid_: join request, membership request, invite

**Whoever may read may propose**:
The one rule for who can push a Proposal: on a world-readable name, anyone whose push is signed; on a Private name, its Signers and Readers. There is no third list. An Unclaimed name refuses nothing anyway, so a Proposal there is allowed and pointless.

**Proposal Read**:
`GET /<name>.git/proposals` — every Proposal a repository holds, as
`{ id, target, tip, pusher, merged }`. Derived on every read and stored nowhere:
the ids and targets from the ref names, the tips and the pusher fingerprints
from the Index, and **Merged** from `merge-base --is-ancestor` against the Cache,
which is synced (and Materialized, on a cold container) first because the Index
holds no commits to walk. Gated exactly as the Provenance Read is — the
deployment credential, then the Read Challenge on a Private name — and it does
not exist at all on a deployment that does not offer Proposals. *Superseded* is
deliberately not reported: ADR-0018 admits it only if the same walk yields it
free, and it does not.
_Avoid_: list endpoint, PR list, the proposals API

## Host merges (ADR-0022)

**Host Merge**:
A merge the host performs on request, where the deployment sets `WALGIT_MERGE`: `POST /_walgit/merge?repo=` moves a target branch to a source by **fast-forward**, or to one new **squash** commit whose only parent is the target and whose tree is git's three-way merge. A compare-and-swap: the caller names the commit the target is **expected** at, and a target that moved is a 409 with nothing written. It is a **push the host makes** — built in a scratch repository on the Cache's objects and pushed into the Cache — so the size caps, append-only, the publish's compare-and-swap and the Announce all apply as to any push. A conflict is a 409 naming the paths, never a marker. A name holding a **Signer List** refuses it, because the host holds no key and makes no Push Certificate. A squash-merged Proposal is not **Merged**: Merged is ancestry and stays so.
_Avoid_: accept (a Signer's push accepts a Proposal), PR merge, auto-merge
_Disambiguate_: not **Merged**, which is a Proposal's derived state; a Host Merge can produce it only by fast-forward.

## Scoped tokens (ADR-0021)

**Scoped Token**:
A credential for exactly one repository, minted by somebody else: a compact JWT signed with Ed25519 (`alg: EdDSA`) whose claims are `repo` (an exact repository id, never a prefix or a pattern), `mode` (`read` or `write`), `exp` and `iat` (both required) and optionally `sub` (the tenant) and `move_protected` (see **Protected Branch**). The **Issuer** holds the private key; walgit holds only the public keys, in `WALGIT_TOKEN_PUBLIC_KEYS`, so it can verify a token and never make one. Presented where any token is (the Basic-auth password or `Bearer`), verified at the edge before the container wakes and again in the container. Valid only for its repository on every surface (smart HTTP, the web view, the Provenance Read, Proposals, a Watch, every MCP tool call), and the repository list shows it that one name. Anywhere else it is refused with 403, even where an anonymous request is served. A `write` token may create its repository on first push; a `read` token is refused at `git-receive-pack`. Off unless the keys are set.
_Avoid_: API key, access token (too general), PAT, session
_Disambiguate_: the **admin token** is `WALGIT_HTTP_TOKENS`, which reads and writes everything and still does; a Scoped Token never reaches past its claim. Neither is a Read Challenge, which proves a key rather than presenting a grant; both use the one `Authorization` header, so a Scoped Token cannot open a Private repository.

**Issuer**:
Whoever holds the private key and mints Scoped Tokens: the first is one consumer's own service. Outside walgit by construction. `walgit token mint` is an operator's tool for testing and docs, not the issuer.
_Avoid_: auth server, IdP

**Scope**:
The one repository and mode a Scoped Token's claims grant. "Out of scope" is a 403; a token that does not verify at all (expired, badly signed, wrong key, malformed, the wrong `alg`) is a 401.

**Tokens Valid Since**:
A repository's revocation instant, `tokens_valid_since` in its Index: every Scoped Token for that repository whose `iat` is earlier is refused with 401, on every surface. Set by the Admin Route `…/revoke-tokens` (to now, or to a given instant no later than now) and only ever moved forward. Absent means nothing is revoked. It revokes every token for the name issued so far — there is no per-token denylist. Propagation is the next request: the edge, the container and the event fan-out read the Index on every scoped request (an unreadable one refuses), and an open Watch on a covered token is closed when the revoke is announced. Other repositories and the admin token are untouched.
_Avoid_: denylist, blocklist, revoked tokens list

**Admin Route**:
`/_walgit/admin/repos/<name>` — create (optionally with a **Seed**), delete, `…/usage`, and `…/revoke-tokens` (moves **Tokens Valid Since** forward) — answered only to the admin token, so a server holding no store credentials can manage repositories. A Scoped Token is refused there with 403 whatever its Scope; a deployment with no admin token has no Admin Routes (404).
_Avoid_: management API, control plane

**Seed**:
The first commit an Admin Route create may carry: files, a message, an author and a branch. It is built in a scratch repository and **pushed**, so the hooks judge it as they judge any push — never written into the Index directly.
_Avoid_: template, import

## Protected branches (ADR-0031)

**Protected Branch**:
A branch that only the admin token, or a **Scoped Token** carrying the `move_protected` claim, may create, move, force or delete. Named per repository by the deployment, exact names only (`WALGIT_PROTECTED_BRANCHES`, `<repository>:<branch>`), and off unless set. Held in `pre-receive`, so a push of several refs with one protected is refused whole, and by the **Host Merge** route, which is a push the host makes. It protects a branch from moving, not its repository from being deleted by whoever administers it. A setting that cannot be read protects more than it names, never less.
_Avoid_: locked branch, branch rules, branch permissions (there is one rule and one permission)
_Disambiguate_: not **The gate**, which is per repository and judges a Push Certificate's key; and not append-only, which is per deployment and binds every credential.

## The MCP endpoint

**MCP Endpoint**:
`/_walgit/mcp` — a Model Context Protocol server over Streamable HTTP, answered at the edge on every deployment (`shared/mcp.ts`, transported by `worker/mcp.ts`). The rule that decides what belongs on it: **it carries only what the host can answer without the agent's disk** — `agentgit_status` (a name's existence, its Claim, its Reader List, its refs), `agentgit_watch` (block until a ref moves), `agentgit_provenance` (who signed the push that moved one), and the manual as the resource `agentgit://manual`. Accepting a Proposal, writing a credential helper and fetching into a clone act on a tree the host cannot see, so they stay client commands.
_Avoid_: "the API" — it is one more way to ask the questions the existing routes answer, not a second surface with its own answers.

**The gate is not copied**:
The MCP reads reach the host's own gated routes rather than re-deciding anything: `agentgit_status` and `agentgit_provenance` go through `PROVENANCE_PATH` (the deployment credential, then the Read Challenge on a Private name), and `agentgit_watch` subscribes to the **Fan-out** the way a **Watch** client does. A refusal is forwarded verbatim and is the *whole* answer — a Private name an unproven reader asked about leaks no refs, no existence and no lists alongside its 401, which is the property `info/refs` has.

**The watch cap**:
`agentgit_watch` holds a Worker request open, so the five-minute deadline is the **host's** and not the caller's: a longer `timeoutMs` is clamped, not honoured. Reaching it answers `{ timedOut: true }` — an answer, never an error — and calling again loses nothing, because a **Ref Event** is latest state and the next call is current state rather than a replay (ADR-0009).
